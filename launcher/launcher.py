import ctypes
import json
import os
import queue
import shutil
import subprocess
import sys
import threading
import urllib.error
import urllib.request
import webbrowser

APP_NAME = "ApartamentoLauncher"
APPDATA_DIR = os.path.join(os.environ.get("APPDATA", os.path.expanduser("~")), APP_NAME)
CONFIG_FILE = os.path.join(APPDATA_DIR, "config.json")
CLI_LOG = os.path.join(APPDATA_DIR, "cli-last.txt")
MUTEX_NAME = "Local\\ApartamentoLauncher_SingleInstance"
OBS_DEFAULTS = {
    "indexFile": "indice.md",
    "decisionsFile": "decisoes.md",
    "projectDir": "projetos/apartamento-agentes",
}


def ensure_appdata():
    os.makedirs(APPDATA_DIR, exist_ok=True)


def load_config():
    try:
        with open(CONFIG_FILE, "r", encoding="utf-8") as f:
            cfg = json.load(f)
    except (OSError, ValueError):
        return None
    return cfg if isinstance(cfg, dict) else None


def save_config(cfg):
    ensure_appdata()
    with open(CONFIG_FILE, "w", encoding="utf-8") as f:
        json.dump(cfg, f, ensure_ascii=False, indent=2)


def http_json(method, url, payload=None, timeout=5):
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    req = urllib.request.Request(
        url, data=data, headers={"Content-Type": "application/json"}, method=method
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        body = resp.read().decode("utf-8", "replace")
        try:
            return resp.status, json.loads(body)
        except ValueError:
            return resp.status, body


def server_base(cfg):
    return "http://localhost:%d" % int(cfg.get("port", 3000))


def probe_server(cfg, timeout=2):
    try:
        status, _ = http_json("GET", server_base(cfg) + "/api/agents", timeout=timeout)
        return status == 200
    except (urllib.error.URLError, OSError, ValueError):
        return False


def get_obsidian(cfg):
    try:
        _, body = http_json("GET", server_base(cfg) + "/api/settings", timeout=3)
        if isinstance(body, dict):
            return body.get("obsidian") or {}
    except (urllib.error.URLError, OSError, ValueError):
        pass
    return {}


def vault_apply(cfg):
    vault = str(cfg.get("vaultPath", "")).strip()
    if not vault:
        return False, "Vault nao configurado."
    try:
        os.makedirs(vault, exist_ok=True)
    except OSError as e:
        return False, "Nao foi possivel criar o vault: %s" % e
    payload = {
        "vaultPath": vault,
        "indexFile": str(cfg.get("indexFile") or OBS_DEFAULTS["indexFile"]).strip(),
        "decisionsFile": str(cfg.get("decisionsFile") or OBS_DEFAULTS["decisionsFile"]).strip(),
        "projectDir": str(cfg.get("projectDir") or OBS_DEFAULTS["projectDir"]).strip(),
    }
    try:
        status, body = http_json(
            "PUT", server_base(cfg) + "/api/settings/obsidian", payload=payload, timeout=8
        )
    except urllib.error.HTTPError as e:
        detail = str(e)
        try:
            detail = e.read().decode("utf-8", "replace")
        except Exception:
            pass
        return False, "HTTP %d ao aplicar: %s" % (e.code, detail[:300])
    except (urllib.error.URLError, OSError, ValueError) as e:
        return False, "Erro de comunicacao: %s" % e
    if status == 200 and isinstance(body, dict) and body.get("ok"):
        return True, str(body.get("note", "Configuracao aplicada."))
    return False, "Resposta inesperada (%s): %s" % (status, str(body)[:300])


def helper_path(cfg):
    return os.path.join(str(cfg.get("repoDir", "")).strip(), "scripts", "deploy-site.ps1")


def run_helper(cfg, action, timeout=150):
    repo = str(cfg.get("repoDir", "")).strip()
    helper = helper_path(cfg)
    if not os.path.isfile(helper):
        return False, "Helper nao encontrado: %s" % helper
    cmd = [
        "powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass",
        "-File", helper, "-Action", action,
        "-Port", str(int(cfg.get("port", 3000))), "-RootDir", repo,
    ]
    try:
        proc = subprocess.Popen(
            cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
            text=True, encoding="utf-8", errors="replace",
        )
    except OSError as e:
        return False, "Nao foi possivel executar o powershell: %s" % e
    try:
        out, _ = proc.communicate(timeout=timeout)
    except subprocess.TimeoutExpired:
        proc.kill()
        out, _ = proc.communicate()
        return False, (out or "") + "\nTimeout (%ds) aguardando o helper." % timeout
    out = out or ""
    if action == "Start":
        ok = proc.returncode == 0 and "readiness server (HTTP): OK" in out
    else:
        ok = proc.returncode == 0 and "AINDA OCUPADA" not in out
    return ok, out


def start_stack(cfg, log):
    log("Iniciando o site (deploy-site.ps1 -Action Start)...")
    ok, out = run_helper(cfg, "Start")
    for line in out.splitlines():
        if line.strip():
            log("  " + line.strip())
    if not ok:
        log("Falha no start. Ver site-server.log/site-server.err.log em %TEMP%\\opencode.")
        return False
    log("Site pronto: " + server_base(cfg))
    if cfg.get("pendingObsidian"):
        ok2, msg = vault_apply(cfg)
        log("Obsidian: " + msg)
        if ok2:
            cfg["pendingObsidian"] = False
            save_config(cfg)
    if cfg.get("openBrowser", True):
        try:
            webbrowser.open(server_base(cfg))
        except Exception:
            pass
    return True


def stop_stack(cfg, log):
    log("Parando o site (deploy-site.ps1 -Action Stop)...")
    ok, out = run_helper(cfg, "Stop", timeout=90)
    for line in out.splitlines():
        if line.strip():
            log("  " + line.strip())
    log("Stop: " + ("OK" if ok else "concluido com avisos"))
    return ok


def selftest_lines():
    lines = ["python: " + sys.version.split()[0], "config: " + CONFIG_FILE]
    cfg = load_config()
    lines.append("config carregada: " + ("sim" if cfg else "nao"))
    if cfg:
        repo = str(cfg.get("repoDir", "")).strip()
        vault = str(cfg.get("vaultPath", "")).strip()
        lines.append("repoDir: %s (existe=%s)" % (repo, os.path.isdir(repo)))
        lines.append("server.js: %s" % os.path.isfile(os.path.join(repo, "server.js")))
        lines.append("helper: %s" % os.path.isfile(helper_path(cfg)))
        lines.append("node no PATH: " + (shutil.which("node.exe") or "nao"))
        lines.append("vaultPath: %s (existe=%s)" % (vault, os.path.isdir(vault) if vault else "n/a"))
        lines.append("site respondendo: " + ("sim" if probe_server(cfg) else "nao"))
    return lines


def cli(args):
    ensure_appdata()
    action = args[0]
    out_lines = []

    def log(msg):
        out_lines.append(str(msg))

    if action == "--selftest":
        out_lines = selftest_lines()
    else:
        cfg = load_config()
        if not cfg:
            log("Sem configuracao em " + CONFIG_FILE + ". Execute o .exe com duplo clique para a configuração inicial.")
        elif action == "--start-now":
            start_stack(cfg, log)
        elif action == "--stop-now":
            stop_stack(cfg, log)
        elif action == "--status":
            if probe_server(cfg):
                log("site: UP em " + server_base(cfg))
                log("obsidian: " + json.dumps(get_obsidian(cfg), ensure_ascii=False))
            else:
                log("site: DOWN (" + server_base(cfg) + ")")
    text = "\n".join(out_lines)
    try:
        with open(CLI_LOG, "w", encoding="utf-8") as f:
            f.write(text + "\n")
    except OSError:
        pass
    if sys.stdout is not None:
        print(text)


def gui():
    import tkinter as tk
    from tkinter import filedialog, messagebox

    class App:
        def __init__(self, root):
            self.root = root
            self.cfg = load_config()
            self.busy = False
            self.running = False
            self.q = queue.Queue()
            root.title("Apartamento de Agentes — Launcher")
            root.geometry("580x640")
            root.minsize(520, 480)

            top = tk.Frame(root)
            top.pack(fill="x", padx=10, pady=(10, 0))
            self.status_var = tk.StringVar(value="Status: verificando...")
            tk.Label(top, textvariable=self.status_var, font=("Segoe UI", 10, "bold")).pack(anchor="w")

            self.frames = {}
            for name, builder in (("form", self.build_form), ("main", self.build_main)):
                fr = tk.Frame(root)
                fr.pack(fill="both", expand=True, padx=10, pady=6)
                builder(fr)
                self.frames[name] = fr

            logfr = tk.LabelFrame(root, text="Log")
            logfr.pack(fill="both", expand=True, padx=10, pady=(0, 10))
            self.log_text = tk.Text(logfr, height=10, state="disabled", wrap="word")
            sb = tk.Scrollbar(logfr, command=self.log_text.yview)
            self.log_text.configure(yscrollcommand=sb.set)
            self.log_text.pack(side="left", fill="both", expand=True)
            sb.pack(side="right", fill="y")

            self.show_form(self.cfg is None)
            root.after(150, self.poll)
            root.after(600, self.probe_async)
            root.after(5000, self.status_tick)

        def tkv(self, fr, row, label, key, default="", width=42):
            tk.Label(fr, text=label, anchor="w").grid(row=row, column=0, sticky="w", pady=3)
            var = tk.StringVar(value=str((self.cfg or {}).get(key, default)))
            tk.Entry(fr, textvariable=var, width=width).grid(row=row, column=1, columnspan=2, sticky="we", pady=3)
            return var

        def build_form(self, fr):
            fr.columnconfigure(1, weight=1)
            self.vars = {}
            self.vars["repoDir"] = self.tkv(fr, 0, "Pasta do site (repo)", "repoDir", r"C:\IAs\apartamento-agentes")
            tk.Button(fr, text="...", width=3, command=lambda: self.browse(self.vars["repoDir"])).grid(row=0, column=3)
            self.vars["port"] = self.tkv(fr, 1, "Porta do site", "port", "3000", width=8)
            self.vars["vaultPath"] = self.tkv(fr, 2, "Vault do Obsidian (cria se nao existir)", "vaultPath", r"E:\Obsidian")
            tk.Button(fr, text="...", width=3, command=lambda: self.browse(self.vars["vaultPath"])).grid(row=2, column=3)
            tk.Label(fr, text="Avancado do Obsidian (defaults normalmente ok):", anchor="w").grid(row=3, column=0, columnspan=3, sticky="w", pady=(10, 0))
            self.vars["indexFile"] = self.tkv(fr, 4, "Arquivo indice", "indexFile", OBS_DEFAULTS["indexFile"], width=24)
            self.vars["decisionsFile"] = self.tkv(fr, 5, "Arquivo de decisoes", "decisionsFile", OBS_DEFAULTS["decisionsFile"], width=24)
            self.vars["projectDir"] = self.tkv(fr, 6, "Pasta do projeto no vault", "projectDir", OBS_DEFAULTS["projectDir"], width=24)
            self.open_browser_var = tk.BooleanVar(value=bool((self.cfg or {}).get("openBrowser", True)))
            tk.Checkbutton(fr, text="Abrir o site no navegador apos iniciar", variable=self.open_browser_var).grid(row=7, column=0, columnspan=3, sticky="w", pady=(8, 0))
            btns = tk.Frame(fr)
            btns.grid(row=8, column=0, columnspan=3, sticky="e", pady=(10, 0))
            tk.Button(btns, text="Salvar", command=self.on_save).pack(side="left", padx=4)
            if self.cfg is None:
                tk.Button(btns, text="Salvar e iniciar", command=self.save_then_start).pack(side="left", padx=4)
            tk.Button(btns, text="Fechar", command=self.root.destroy).pack(side="left", padx=4)

        def build_main(self, fr):
            self.btn_start = tk.Button(fr, text="Iniciar", command=self.on_start)
            self.btn_start.pack(side="left", padx=4)
            self.btn_stop = tk.Button(fr, text="Parar", command=self.on_stop)
            self.btn_stop.pack(side="left", padx=4)
            tk.Button(fr, text="Abrir site", command=lambda: webbrowser.open(server_base(self.cfg or {"port": 3000}))).pack(side="left", padx=4)
            tk.Button(fr, text="Aplicar Obsidian", command=self.on_apply).pack(side="left", padx=4)
            tk.Button(fr, text="Configuracao...", command=lambda: self.show_form(True)).pack(side="left", padx=4)

        def show_form(self, show):
            for name, fr in self.frames.items():
                fr.pack_forget()
            target = "form" if show else "main"
            if target == "form" and self.cfg is not None:
                for fr in self.frames.values():
                    fr.destroy()
                self.frames = {}
                fr = tk.Frame(self.root)
                fr.pack(fill="both", expand=True, padx=10, pady=6)
                self.build_form(fr)
                self.frames["form"] = fr
            elif target == "main" and "main" not in self.frames:
                for fr in self.frames.values():
                    fr.destroy()
                self.frames = {}
                fr = tk.Frame(self.root)
                fr.pack(fill="both", expand=True, padx=10, pady=6)
                self.build_main(fr)
                self.frames["main"] = fr
                self.refresh_buttons()
            else:
                self.frames[target].pack(fill="both", expand=True, padx=10, pady=6)
                if target == "main":
                    self.refresh_buttons()

        def browse(self, var):
            d = filedialog.askdirectory(initialdir=var.get() or os.path.expanduser("~"))
            if d:
                var.set(os.path.normpath(d))

        def log(self, msg):
            self.q.put(("log", msg))

        def on_save(self):
            if not self.vars:
                return True
            repo = self.vars["repoDir"].get().strip()
            vault = self.vars["vaultPath"].get().strip()
            try:
                port = int(self.vars["port"].get().strip())
            except ValueError:
                messagebox.showerror("Launcher", "Porta invalida.")
                return False
            if not os.path.isfile(os.path.join(repo, "server.js")):
                messagebox.showerror("Launcher", "server.js nao encontrado em:\n" + repo)
                return False
            if not vault or not os.path.isabs(vault):
                messagebox.showerror("Launcher", "Informe um caminho absoluto para o vault do Obsidian.")
                return False
            drive = os.path.splitdrive(vault)[0]
            if drive and not os.path.exists(drive + "\\"):
                messagebox.showerror("Launcher", "A unidade do vault nao existe: " + drive)
                return False
            if not (1 <= port <= 65535):
                messagebox.showerror("Launcher", "Porta fora do intervalo 1-65535.")
                return False
            old = self.cfg or {}
            self.cfg = {
                "repoDir": os.path.normpath(repo),
                "port": port,
                "vaultPath": os.path.normpath(vault),
                "indexFile": self.vars["indexFile"].get().strip() or OBS_DEFAULTS["indexFile"],
                "decisionsFile": self.vars["decisionsFile"].get().strip() or OBS_DEFAULTS["decisionsFile"],
                "projectDir": self.vars["projectDir"].get().strip() or OBS_DEFAULTS["projectDir"],
                "openBrowser": bool(self.open_browser_var.get()),
                "pendingObsidian": True,
            }
            if probe_server(self.cfg):
                obs_now = get_obsidian(self.cfg)
                same = all(str(obs_now.get(k, "")) == str(self.cfg[k]) for k in ("vaultPath", "indexFile", "decisionsFile", "projectDir"))
                if same:
                    self.cfg["pendingObsidian"] = False
            save_config(self.cfg)
            self.log("Configuracao salva em " + CONFIG_FILE)
            self.show_form(False)
            if self.cfg.get("pendingObsidian"):
                self.spawn(lambda: self.apply_obsidian_thread())
            return True

        def refresh_buttons(self):
            self.btn_start.configure(text="Reiniciar" if self.running else "Iniciar", state="disabled" if self.busy else "normal")
            self.btn_stop.configure(state="disabled" if (self.busy or not self.running) else "normal")

        def probe_async(self):
            if not self.cfg:
                self.apply_status(False, "")
                return

            def worker():
                running = probe_server(self.cfg)
                vault = ""
                if running:
                    vault = str(get_obsidian(self.cfg).get("vaultPath") or "").strip()
                self.q.put(("status", running, vault))

            threading.Thread(target=worker, daemon=True).start()

        def apply_status(self, running, vault):
            self.running = running
            if not self.cfg:
                self.status_var.set("Status: sem configuracao — preencha a tela inicial")
            elif running:
                detail = " | vault: " + (vault or "nao configurado")
                self.status_var.set("Status: rodando — " + server_base(self.cfg) + detail)
            else:
                self.status_var.set("Status: parado — " + server_base(self.cfg))
            self.refresh_buttons()

        def status_tick(self):
            self.probe_async()
            self.root.after(5000, self.status_tick)

        def spawn(self, fn):
            self.busy = True
            self.refresh_buttons()

            def worker():
                try:
                    fn()
                except Exception as e:
                    self.log("Erro inesperado: %s" % e)
                finally:
                    self.busy = False
                    self.q.put(("done",))

            threading.Thread(target=worker, daemon=True).start()

        def apply_obsidian_thread(self):
            ok, msg = vault_apply(self.cfg)
            self.log("Obsidian: " + msg)
            if ok:
                self.cfg["pendingObsidian"] = False
                save_config(self.cfg)

        def save_then_start(self):
            if self.on_save():
                self.on_start()

        def on_start(self):
            if not self.cfg or self.busy:
                return

            def run():
                start_stack(self.cfg, self.log)

            self.spawn(run)

        def on_stop(self):
            if not self.cfg or self.busy:
                return
            self.spawn(lambda: stop_stack(self.cfg, self.log))

        def on_apply(self):
            if not self.cfg or self.busy:
                return
            if not probe_server(self.cfg):
                messagebox.showwarning("Launcher", "O site nao esta respondendo. Inicie primeiro.")
                return
            self.spawn(lambda: self.apply_obsidian_thread())

        def poll(self):
            try:
                while True:
                    item = self.q.get_nowait()
                    kind = item[0]
                    if kind == "log":
                        self.log_text.configure(state="normal")
                        self.log_text.insert("end", str(item[1]) + "\n")
                        self.log_text.see("end")
                        self.log_text.configure(state="disabled")
                    elif kind == "status":
                        self.apply_status(item[1], item[2])
                    elif kind == "done":
                        self.probe_async()
            except queue.Empty:
                pass
            self.root.after(150, self.poll)

    root = tk.Tk()
    App(root)
    root.protocol("WM_DELETE_WINDOW", root.destroy)
    root.mainloop()


def main():
    kernel32 = ctypes.windll.kernel32
    kernel32.CreateMutexW(None, False, MUTEX_NAME)
    if kernel32.GetLastError() == 183:
        sys.exit(0)
    args = [a for a in sys.argv[1:] if a.startswith("--")]
    if args:
        cli(args)
        return
    try:
        gui()
    except Exception as e:
        ensure_appdata()
        with open(os.path.join(APPDATA_DIR, "gui-error.log"), "w", encoding="utf-8") as f:
            f.write(repr(e))
        raise


if __name__ == "__main__":
    main()