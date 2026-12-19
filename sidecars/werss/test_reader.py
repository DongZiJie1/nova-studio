import base64
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import requests
import reader


class Tests(unittest.TestCase):
    def test_confirm(self):
        with tempfile.TemporaryDirectory() as tmp, requests.Session() as session:
            path = Path(tmp)/"weread.session"
            session.cookies.set("wr_skey", "fixture")
            session.cookies.set("wr_vid", "123")
            with patch.object(reader, "SESSION", path), patch.object(reader, "request", side_effect=[
                {"uid":"fixture"}, {"succeed": True}, {"vid":123}
            ]), patch.object(reader, "emit") as out:
                self.assertTrue(reader.login(session)["connected"])
                self.assertTrue(base64.b64decode(out.call_args.kwargs["qr"]).startswith(b"\x89PNG"))
                self.assertNotIn("fixture",json.dumps(out.call_args.kwargs))
                self.assertEqual(json.loads(path.read_text()), {"wr_skey":"fixture","wr_vid":"123"})
                if os.name != "nt":
                    self.assertEqual(path.stat().st_mode & 0o777,0o600)

    def test_web_confirmation_without_set_cookie(self):
        def response(data):
            r = requests.Response()
            r.status_code = 200
            r._content = json.dumps(data).encode()
            r._content_consumed = True
            return r

        with tempfile.TemporaryDirectory() as tmp, requests.Session() as client:
            path = Path(tmp)/"weread.session"
            with patch.object(reader, "SESSION", path), patch.object(reader, "emit") as out, \
                    patch.object(client, "request", side_effect=[
                        response({"uid":"test"}),
                        response({"data":{"succeed":True,"webLoginVid":123,"accessToken":"secret+"}}),
                        response({"vid":123})
                    ]) as calls:
                self.assertEqual(reader.login(client), {"connected":True})
                self.assertEqual(calls.call_args.kwargs["params"], {"userVid":"123"})
                self.assertEqual(json.loads(path.read_text()), {"wr_vid":"123","wr_skey":"secret%2B"})
                self.assertNotIn("secret", str(out.call_args_list))

    def test_reject_incomplete_or_invalid_session(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp)/"weread.session"
            path.write_text("old")
            for fields, profile in [({}, {}), ({"webLoginVid":123}, {"vid":456}),
                                    ({"webLoginVid":123}, {"errcode":-2012})]:
                with requests.Session() as client, patch.object(reader, "SESSION", path), \
                        patch.object(reader, "emit"), patch.object(reader, "request", side_effect=[
                            {"uid":"test"}, {"succeed":True,"accessToken":"secret",**fields}, profile
                        ]), self.assertRaises(reader.Problem):
                    reader.login(client)
                self.assertEqual(path.read_text(), "old")

    def test_expired(self):
        with patch.object(reader,"request",side_effect=[{"uid":"test"},{"logicCode":"LOGIN_TIMEOUT"}]),patch.object(reader,"emit"):
            with self.assertRaises(reader.Problem):
                reader.login(None)

    def test_article_size_limit_is_separate_from_api(self):
        def fetch(path, size):
            response = requests.Response()
            response.status_code = 200
            response._content = b"<html>" + b"x" * (size - 13) + b"</html>"
            response._content_consumed = True
            with requests.Session() as client, patch.object(client, "request", return_value=response):
                return reader.request(client, path)

        self.assertTrue(fetch("/web/mp/content", 4_225_627).endswith("</html>"))
        for path, mib in [("/api/mp/cover", 4), ("/web/mp/content", 16)]:
            with self.assertRaisesRegex(reader.Problem, f"{mib} MiB"):
                fetch(path, mib * 1024 * 1024 + 1)

    def test_expired_json_is_not_article_html(self):
        for code in (-2012, "-2013"):
            response = requests.Response()
            response.status_code = 200
            response._content = json.dumps({"errCode":code}).encode()
            response._content_consumed = True
            with requests.Session() as client, patch.object(client,"request",return_value=response):
                with self.assertRaises(reader.Expired):
                    reader.request(client, "/web/mp/content")

    def test_renewal(self):
        with tempfile.TemporaryDirectory() as tmp, requests.Session() as client:
            path = Path(tmp)/"weread.session"
            path.write_text("old")
            os.utime(path,(1000,1000))
            client.cookies.update({"wr_vid":"12","wr_rt":"fixture","wr_skey":"old"})
            with patch.object(reader,"SESSION",path),patch.object(reader,"request",return_value={}):
                with self.assertRaises(reader.Expired):
                    reader.renew(client)
                self.assertEqual(path.read_text(),"old")
            def respond(session, endpoint, **kwargs):
                if endpoint == "/web/login/renewal":
                    session.cookies.set("wr_skey","new")
                    return {}
                return {"vid":12}
            with patch.object(reader,"SESSION",path),patch.object(reader,"request",side_effect=respond):
                self.assertEqual(reader.renew(client),{"renewed":True})
                self.assertEqual(json.loads(path.read_text())["wr_skey"],"new")
                self.assertEqual(path.stat().st_mtime,1000)

    def test_caption_without_images(self):
        html = ('<meta property="og:url" content="https://mp.weixin.qq.com/s?__biz=Mzk2NDQ2ODY2Mg==&mid=1&idx=1&sn=test">'
                '<meta property="og:description" content="' + '文章说明'*30 + '&lt;script&gt;"><div id="img_swiper"></div>')
        with patch.object(reader,"request",side_effect=[{"reviewId":"MP_WXS_3964468662_test"},html]):
            result = reader.latest(None,"Mzk2NDQ2ODY2Mg==")
            self.assertTrue(result["caption"])
            self.assertNotIn("<script>",result["encoded"])

    def test_short_link_canonical_and_redirect(self):
        short = "https://mp.weixin.qq.com/s/sample"
        long = "https://mp.weixin.qq.com/s?__biz=Mzk2NDQ2ODY2Mg==&mid=1&idx=1&sn=a"
        clean = long.replace("==","%3D%3D")
        for page in [(clean, ""), (None, f'<meta property="og:url" content="{long}&amp;scene=2">'),
                     (None, f'var msg_link = "{long}";')]:
            with patch.object(reader, "public_page", return_value=page) as fetch:
                self.assertEqual(reader.resolve_short(None, short, "Example"), clean)
                self.assertEqual(fetch.call_count, 1)
        for url in [long.replace("mp.weixin.qq.com","example.com"),short,long.split("&sn")[0]]:
            self.assertIsNone(reader.canonical_link(url))

    def test_short_link_verified_search_and_cached_account(self):
        short = "https://mp.weixin.qq.com/s/sample"
        biz = "Mzk2NDQ2ODY2Mg=="
        html = f'<meta property="og:url" content="https://mp.weixin.qq.com/s?__biz={biz}&mid=1&idx=1&sn=a">'
        for known in [biz, None]:
            with patch.object(reader,"public_page",side_effect=[(None,""),(None,html)]) as fetch, \
                    patch.object(reader,"article_cover",return_value=({"name":"Example"},"review")), \
                    patch.object(reader,"request",return_value=html):
                self.assertIn("__biz=",reader.resolve_short(None,short,"example",known))
                self.assertEqual(fetch.call_count,1 if known else 2)
        with patch.object(reader,"article_cover",return_value=({"name":"other"},"review")):
            self.assertIsNone(reader.verified_link(None,"example",[biz]))
        with patch.object(reader,"article_cover",return_value=({"name":"Example"},"review")):
            self.assertIsNone(reader.verified_link(None,"example",[biz,"MTIz"]))

    def test_body(self):
        with patch.object(reader,"request",side_effect=[
            {"reviewId":"MP_WXS_3964468662_key~test","title":"论文"},
            '<meta property="og:url" content="https://mp.weixin.qq.com/s?__biz=Mzk2NDQ2ODY2Mg=='
            '&amp;mid=123&amp;idx=1&amp;sn=abc&amp;scene=24">'
            '<article id="js_content"><p>论文内容</p><script>noise</script></article>'
        ]) as request:
            post = reader.latest(None,"Mzk2NDQ2ODY2Mg==")
            self.assertEqual(request.call_args_list[0].kwargs["params"]["bookId"],"MP_WXS_3964468662")
            self.assertEqual(post["link"],"https://mp.weixin.qq.com/s?__biz=Mzk2NDQ2ODY2Mg%3D%3D&mid=123&idx=1&sn=abc")
            self.assertEqual(post["encoded"],"<p>论文内容</p>")

    def test_no_guessed_link(self):
        for url in ("", "https://mp.weixin.qq.com/s?__biz=other&mid=1&idx=1&sn=a",
                    "https://example.org/s?__biz=abc&mid=1&idx=1&sn=a",
                    "https://mp.weixin.qq.com/s?__biz=abc&mid=1&idx=1"):
            doc = reader.BeautifulSoup(f'<meta property="og:url" content="{url}">', "html.parser")
            with self.assertRaises(reader.Problem):
                reader.original_link(doc, "abc")

    def test_reject_invalid_article(self):
        for review in ("MP_WXS_9999_key","MP_WXS_3964468662_key"):
            with patch.object(reader,"request",side_effect=[{"reviewId":review},"<title>验证码</title>"]):
                with self.assertRaises(reader.Problem):
                    reader.latest(None,"Mzk2NDQ2ODY2Mg==")
