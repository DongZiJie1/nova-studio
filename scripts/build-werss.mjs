import { execFileSync } from "node:child_process";
import { mkdirSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
const target = execFileSync("rustc", ["-vV"], { encoding: "utf8" }).match(/^host: (.+)$/m)[1].trim();
const source = resolve("sidecars/werss");
const dist = resolve("src-tauri/binaries");
const cwd = resolve("src-tauri/target/werss-build");
if (process.argv.includes("--if-missing") && existsSync(join(dist, "nova-werss-"+target+(process.platform === "win32" ? ".exe" : "")))) process.exit(0);
mkdirSync(cwd, { recursive: true });
const run = (file, ...args) => execFileSync(file, args, {cwd, stdio:"inherit"});
const python = join(cwd, "env", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
run("uv","venv","--allow-existing","--python","3.12","env");
run("uv","pip","sync","--python",python,join(source,"requirements.txt"));
run(python,"-m","PyInstaller","--noconfirm","--onefile","--name","nova-werss-"+target,
  "--add-data",join(source,"LICENSE")+":.","--distpath",dist,join(source,"reader.py"));
