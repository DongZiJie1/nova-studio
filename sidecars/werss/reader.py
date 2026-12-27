"""Nova's isolated WeRSS WeRead adapter, derived from rachelos/we-mp-rss
v1.5.3 driver/weread_qr.py and core/wx/model/weread_mp.py. See LICENSE.
One operation per child. Session data never goes through Studio IPC.
"""
import base64
from html import escape, unescape
import io
import json
import os
from pathlib import Path
import re
import sys
import tempfile
import time
from urllib.parse import parse_qs, quote, unquote, urlencode, urlsplit

import requests
from bs4 import BeautifulSoup
import qrcode
from qrcode.image.pure import PyPNGImage

HOST = "https://weread.qq.com"
SESSION = Path("weread.session")


class Problem(Exception):
    pass


class Expired(Problem):
    def __init__(self):
        super().__init__("微信读书授权已过期，请重新扫码")


def emit(**data):
    print(json.dumps(data), flush=True)


def save(client, previous=None):
    with tempfile.NamedTemporaryFile(dir=".", mode="w", delete=False) as f:
        json.dump(client.cookies.get_dict(), f)
    if previous:
        # Only an explicit login should trigger an immediate scheduled run.
        os.utime(f.name, ns=(previous.st_atime_ns, previous.st_mtime_ns))
    os.replace(f.name, SESSION)


def request(client, path, *, timeout=18, params=None, body=None):
    with client.request("POST" if body else "GET", HOST + path, params=params,
                        data=json.dumps(body, separators=(",", ":")) if body else None,
                        headers={"Content-Type": "application/json"} if body else None, timeout=(6, timeout), allow_redirects=False, stream=True) as response:
        if response.status_code in (401, 403):
            raise Expired()
        if response.status_code != 200:
            raise Problem("微信读书暂时无法访问，请稍后再试")
        # Article pages include large embedded scripts and styles, unlike JSON APIs.
        limit_mib = 16 if path == "/web/mp/content" else 4
        data = bytearray()
        for chunk in response.iter_content(65536):
            if len(data) + len(chunk) > limit_mib * 1024 * 1024:
                raise Problem(f"微信读书响应超过 {limit_mib} MiB，已停止读取")
            data.extend(chunk)
        if path == "/web/mp/content" and not data.lstrip().startswith(b"{"):
            return data.decode("utf-8")
        value = json.loads(data)
        if not isinstance(value, dict):
            raise Problem("微信读书响应异常")
        inner = value.get("data")
        result = {**value, **inner} if isinstance(inner, dict) else value
        code = result.get("errCode") or result.get("errcode")
        if str(code) in ("-2012", "-2013", "401", "403"):
            raise Expired()
        if path == "/web/mp/content" or (code and str(code) != "0"):
            raise Problem("微信读书接口暂时无法返回内容，请稍后再试")
        return result


def confirm_session(client, result):
    # WeRead Web sets these two cookies in JavaScript after phone confirmation.
    vid = result.get("webLoginVid")
    token = result.get("accessToken")
    if vid is not None and isinstance(token, str) and token:
        for cookie in list(client.cookies):
            if cookie.name in ("wr_vid", "wr_skey"):
                client.cookies.clear(cookie.domain, cookie.path, cookie.name)
        client.cookies.set("wr_vid", str(vid), domain="weread.qq.com", secure=True)
        client.cookies.set("wr_skey", quote(token, safe=""), domain="weread.qq.com", secure=True)
    cookies = client.cookies.get_dict()
    account = cookies.get("wr_vid", "")
    if not re.fullmatch(r"[1-9][0-9]{0,19}", account) or not cookies.get("wr_skey"):
        raise Problem("手机已确认，但微信读书未返回完整的网页授权")
    if vid is not None and str(vid) != account:
        raise Problem("微信读书扫码账号与网页授权不一致")
    profile = request(client, "/api/userInfo", params={"userVid": account})
    if (profile.get("errCode") or profile.get("errcode")
            or str(profile.get("vid", profile.get("userVid", account))) != account
            or not (profile.get("vid") or profile.get("userVid") or profile.get("name"))):
        raise Problem("手机已确认，但微信读书网页账号校验失败")


def login(client):
    uid = request(client, "/api/auth/getLoginUid").get("uid")
    if not isinstance(uid, str) or not uid:
        raise Problem("无法生成登录二维码")
    image = qrcode.make(HOST + "/web/confirm?" + urlencode({"uid":uid}), image_factory=PyPNGImage)
    out = io.BytesIO()
    image.save(out)
    emit(qr=base64.b64encode(out.getvalue()).decode("ascii"))
    deadline = time.monotonic() + 155
    while time.monotonic() < deadline:
        try:
            result = request(client, "/api/auth/getLoginInfo",
                             params={"uid":uid,"otp":""},timeout=70)
        except requests.Timeout:
            continue
        if result.get("succeed") is True or result.get("succeed") == 1:
            confirm_session(client, result)
            save(client)
            return {"connected":True}
        code = result.get("logicCode")
        if code == "NEED_OTP":
            raise Problem("需要微信读书额外验证，请在官方应用完成验证后重试")
        if code in ("LOGIN_TIMEOUT","LOGIN_CANCEL"):
            break
        time.sleep(3)
    raise Problem("二维码已失效，请重新扫码")


def original_link(doc, biz):
    # A WeRead review ID is not a shareable WeChat short link.
    meta = doc.select_one('meta[property="og:url"][content]')
    if meta:
        url = urlsplit(meta["content"])
        query = parse_qs(url.query, keep_blank_values=True)
        keys = ("__biz", "mid", "idx", "sn")
        if (url.scheme == "https" and url.netloc == "mp.weixin.qq.com" and url.path == "/s"
                and query.get("__biz") == [biz]
                and all(len(query.get(k, [])) == 1 and query[k][0] for k in keys)):
            return "https://mp.weixin.qq.com/s?" + urlencode({k: query[k][0] for k in keys})
    raise Problem("微信读书未提供与该公众号匹配的原文链接")


def canonical_link(raw):
    try:
        url = urlsplit(raw)
        query = parse_qs(url.query, keep_blank_values=True)
        keys = ("__biz", "mid", "idx", "sn")
        if (url.scheme != "https" or url.netloc != "mp.weixin.qq.com" or url.path != "/s"
                or not all(len(query.get(k, [])) == 1 and query[k][0] for k in keys)):
            return None
        number = base64.b64decode(query["__biz"][0], validate=True)
        if not re.fullmatch(rb"[0-9]{1,20}", number):
            return None
        return "https://mp.weixin.qq.com/s?" + urlencode({k: query[k][0] for k in keys})
    except ValueError:
        return None


def public_page(url, limit):
    # Deliberately outside the authenticated WeRead session. Never follow redirects.
    with requests.get(url, stream=True, timeout=(4, 8), allow_redirects=False) as response:
        if response.is_redirect:
            return canonical_link(response.headers.get("Location", "")), ""
        if response.status_code != 200:
            return None, ""
        raw = bytearray()
        for chunk in response.iter_content(65536):
            if len(raw) + len(chunk) > limit:
                break
            raw.extend(chunk)
        return None, raw.decode("utf-8", errors="replace")


def resolve_short(client, short, name, known=None):
    if not re.fullmatch(r"https://mp\.weixin\.qq\.com/s/[A-Za-z0-9_~-]{1,256}", short):
        raise Problem("公众号文章地址无效")
    direct, html = public_page(short, 16 * 1024 * 1024)
    if direct:
        return direct
    doc = BeautifulSoup(html, "html.parser")
    for node in doc.select('meta[property="og:url"][content], link[rel="canonical"][href]'):
        link = canonical_link(node.get("content") or node.get("href") or "")
        if link:
            return link

    for raw in re.findall(r"""(?:var\s+)?msg_link\s*=\s*["']([^"']+)""", html):
        link = canonical_link(unescape(raw.replace(r"\x26", "&")))
        if link:
            return link

    if known:
        link = verified_link(client, name, [known])
        if link:
            return link
    # Only the public account name goes to search. Never send article/share URLs or cookies.
    name = name.strip()
    if not name or not re.fullmatch(r"[\w .·（）()\-]{2,60}", name):
        return None
    _, results = public_page("https://www.bing.com/search?" + urlencode({
        "q": f'"{name}" "mp.weixin.qq.com/s?__biz="'}), 2 * 1024 * 1024)
    candidates = set()
    for match in re.finditer(r"__biz=([A-Za-z0-9+/]{4,28}={0,2})", unquote(unescape(results))):
        biz = match[1]
        try:
            number = base64.b64decode(biz, validate=True)
        except ValueError:
            continue
        if re.fullmatch(rb"[0-9]{1,20}", number):
            candidates.add(biz)
    if len(candidates) > 5:
        return None
    return verified_link(client, name, candidates)


def verified_link(client, name, candidates):
    verified = []
    for biz in sorted(candidates):
        cover, review = article_cover(client, biz)
        if str(cover.get("name", "")).strip().casefold() == name.strip().casefold():
            verified.append((biz, review))
    if len(verified) != 1:
        return None
    biz, review = verified[0]
    page = request(client, "/web/mp/content", params={"reviewId": review})
    return original_link(BeautifulSoup(page, "html.parser"), biz)


def article_cover(client, biz):
    number = base64.b64decode(biz,validate=True).decode("ascii")
    if not re.fullmatch(r"[0-9]{1,20}", number):
        raise Problem("无法解析公众号 ID，请提供含 __biz 的微信长链接")
    book = "MP_WXS_" + number
    cover = request(client, "/api/mp/cover",params={"bookId":book})
    review = cover.get("reviewId","")
    if not review.startswith(book + "_") or not re.fullmatch(r"[\w~-]{1,256}",review):
        raise Problem("微信读书未返回该公众号的最新文章，请稍后重试")
    return cover, review


def latest(client, biz):
    cover, review = article_cover(client, biz)
    html = request(client,"/web/mp/content",params={"reviewId":review})
    doc = BeautifulSoup(html,"html.parser")
    content = doc.select_one("#js_content, .rich_media_content")
    if not content or len(content.get_text(strip=True)) < 80:
        description = doc.select_one('meta[property="og:description"][content]')
        if doc.select_one("#img_swiper, #img_list") and description and len(description["content"].strip()) >= 80:
            return {"title": str(cover.get("title") or "")[:160], "link": original_link(doc, biz),
                    "encoded": "<p>" + escape(description["content"].strip()) + "</p>", "caption": True}
        if not content:
            raise Problem("微信读书未提供可读正文或图文说明")
    for tag in content.select("script,style,iframe,form,noscript"):
        tag.decompose()
    return {"title":str(cover.get("title") or "")[:160],
            "link":original_link(doc, biz),
            "encoded":content.decode_contents().strip()}


def renew(client):
    previous = SESSION.stat()
    cookies = client.cookies.get_dict()
    if not cookies.get("wr_rt") or not cookies.get("wr_vid"):
        raise Expired()
    request(client, "/web/login/renewal", body={"rq": "%2Fweb%2Fbook%2Fread", "ql": True})
    updated = client.cookies.get_dict()
    if not updated.get("wr_skey") or updated["wr_skey"] == cookies.get("wr_skey"):
        raise Expired()
    confirm_session(client, {"webLoginVid": cookies["wr_vid"]})
    save(client, previous)
    return {"renewed": True}


def main():
    os.umask(0o077)
    args = json.loads(sys.stdin.readline())
    with requests.Session() as client:
        client.headers.update({"Origin":HOST,"Referer":HOST+"/", "Accept": "application/json, text/plain, */*", "Accept-Language": "zh-CN,zh;q=0.9"})
        if args["action"] == "login":
            return login(client)
        if args["action"] in ("renew", "latest", "resolve") and SESSION.is_file():
            for k,v in json.loads(SESSION.read_text()).items():
                client.cookies.set(k,v,domain="weread.qq.com",path="/")
        if args["action"] == "resolve":
            return {"link": resolve_short(client, args["article"], args["name"], args.get("known"))}
        if args["action"] in ("renew", "latest") and SESSION.is_file():
            if args["action"] == "renew":
                return renew(client)
            return latest(client,args["biz"])
        raise Problem("请先扫码登录微信读书")


if __name__ == "__main__":
    try:
        emit(**main())
    except Expired:
        emit(expired=True)
    except Problem as error:
        emit(error=str(error))
    except Exception:
        emit(error="微信读书请求失败，请检查网络、授权或文章链接")
