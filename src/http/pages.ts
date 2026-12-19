// The pages a person sees: the info page at / and the iPhone set-up page. German, as its two users are.

const escape = (s: string) => s.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);

function shell(title: string, body: string): string {
  return `<!doctype html>
<html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex">
<title>${title}</title>
<style>
:root{color-scheme:light dark}
*{box-sizing:border-box}
body{margin:0;font:17px/1.5 system-ui,sans-serif;background:Canvas;color:CanvasText}
header{background:#ff6600;color:#1d1714}
header>div,main{max-width:40rem;margin:auto;padding:1.75rem 1.25rem}
h1{font-size:2rem;line-height:1.1;margin:0 0 .5rem}
p{margin:0 0 1rem}
li{margin-bottom:.75rem}
code{word-break:break-all;background:color-mix(in srgb,CanvasText 8%,Canvas);padding:.15rem .4rem;border-radius:.3rem}
button,.button{display:block;width:100%;min-height:3.4rem;padding:.9rem;border:0;border-radius:.9rem;background:#1d1714;color:#fff;font:600 1.1rem system-ui;text-align:center;text-decoration:none;cursor:pointer}
</style></head><body>${body}</body></html>`;
}

export function infoPage(resource: string): string {
  return shell(
    "Migros für Claude",
    `<header><div><h1>Migros für Claude</h1><p>Hier läuft ein Connector für Claude, keine Website zum Benutzen.</p></div></header>
<main><ol>
<li>In Claude unter Einstellungen → Connectors einen eigenen Connector mit dieser Adresse hinzufügen: <code>${escape(resource)}</code></li>
<li>Mit einem freigegebenen Google-Konto anmelden.</li>
<li>Auf dem iPhone, das die Einkaufsliste überträgt: <a href="/iphone">iPhone einrichten</a>.</li>
</ol></main>`
  );
}

export function iphoneStartPage(): string {
  return shell(
    "iPhone einrichten",
    `<header><div><h1>iPhone einrichten</h1><p>Diese Seite bitte auf dem iPhone öffnen, dessen Migros-Konto verbunden wird.</p>
<a class="button" href="/iphone/start">Mit Google anmelden</a></div></header>
<main><p>Danach bekommst du das Skript für die App Scriptable. Passwort und Migros-Anmeldung bleiben auf dem iPhone.</p></main>`
  );
}

export function iphoneScriptPage(script: string): string {
  return shell(
    "Skript kopieren",
    `<header><div><h1>Skript kopieren</h1><p>Das Skript muss innert 15 Minuten einmal gestartet werden. Danach ist das iPhone gekoppelt.</p>
<button id="copy" type="button">Skript kopieren</button><p id="state" role="status"></p></div></header>
<main><ol>
<li><b>Skript kopieren</b> antippen.</li>
<li>In Scriptable auf <b>+</b> tippen, einsetzen und das Skript <b>Migros Sync</b> nennen.</li>
<li>Mit <b>▶</b> starten und einmal bei Migros anmelden.</li>
<li>In der App Kurzbefehle unter <b>Automation</b>: neue Automation, <b>App</b>, <b>Migros</b>, «Wird geöffnet», «Sofort ausführen», dann die Aktion <b>Run Script</b> von Scriptable mit <b>Migros Sync</b>.</li>
</ol>
<textarea id="script" readonly style="width:100%;height:12rem;font:13px ui-monospace,monospace">${escape(script)}</textarea></main>
<script>
const box=document.getElementById("script"),state=document.getElementById("state");
document.getElementById("copy").addEventListener("click",async()=>{
  try{await navigator.clipboard.writeText(box.value);state.textContent="Kopiert. Jetzt Scriptable öffnen."}
  catch{box.focus();box.select();state.textContent="Bitte den markierten Text unten kopieren."}
});
</script>`
  );
}
