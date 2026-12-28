/**
 * Page building. `html` escapes everything put into it unless it is itself the
 * result of `html`, so forgetting to escape a student's text is not possible by
 * accident.
 */
export class Html {
    constructor(readonly value: string) {}
}

type Part = Html | string | number | null | undefined | false | Part[];

function render(part: Part): string {
    if (part instanceof Html) return part.value;
    if (Array.isArray(part)) return part.map(render).join('');
    if (part === null || part === undefined || part === false) return '';
    return String(part)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

export function html(strings: TemplateStringsArray, ...parts: Part[]): Html {
    return new Html(strings.reduce((out, s, i) => out + render(parts[i - 1]) + s));
}

export const STYLE = `
:root { --bg:#fff; --fg:#1d2125; --muted:#667079; --line:#e3e6e9; --card:#f7f8f9; --accent:#31688e; --on:#fff;
        --good:#2e7d32; --warn:#a84300; }
@media (prefers-color-scheme: dark) {
  :root { --bg:#15171a; --fg:#e8e8e8; --muted:#9aa0a6; --line:#2c3036; --card:#1c1f23; --accent:#76a7c8; --on:#10202b;
          --good:#7fc784; --warn:#ff9b52; }
}
html { scrollbar-gutter:stable; }
* { box-sizing:border-box; }
[hidden] { display:none !important; }
body { margin:0; background:var(--bg); color:var(--fg);
       font:16px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif; }
.wrap { max-width:960px; margin:0 auto; padding:1.25rem 1rem 3rem; }
h1 { font-size:1.45rem; line-height:1.3; margin:1.5rem 0 .4rem; }
h2 { font-size:1.08rem; margin:2rem 0 .5rem; }
p { margin:.4rem 0 .9rem; }
a { color:var(--accent); }
.muted { color:var(--muted); font-size:.9rem; }
.good { color:var(--good); } .warn { color:var(--warn); }
header { display:flex; align-items:center; justify-content:space-between; gap:.5rem 1rem; margin-bottom:.5rem; }
header form { display:flex; align-items:center; gap:.7rem; flex:none; }
summary { cursor:pointer; }
.courses { position:relative; } .courses summary { font-weight:600; padding:.35rem 0; }
.courses .list { position:absolute; z-index:2; left:0; top:100%; min-width:16rem; max-width:80vw; padding:.35rem 0; background:var(--bg);
  border:1px solid var(--line); border-radius:10px; box-shadow:0 6px 20px rgb(0 0 0 / .15); }
.courses .list a { display:block; padding:.55rem .9rem; text-decoration:none; }
.courses .list a:hover { background:var(--card); }
.courses .all:not(:first-child) { border-top:1px solid var(--line); }
nav { display:flex; flex-wrap:wrap; align-items:center; gap:.3rem 1.1rem; padding-bottom:.8rem; border-bottom:1px solid var(--line); }
nav a { text-decoration:none; padding:.35rem 0; }
nav a.on { font-weight:600; color:var(--fg); }
.card { display:block; border:1px solid var(--line); border-radius:10px; padding:.85rem 1rem; margin:.7rem 0; }
a.card { color:inherit; text-decoration:none; }
a.card:hover { border-color:var(--accent); }
.card .top { display:flex; justify-content:space-between; gap:1rem; }
.message { background:var(--card); border-left:3px solid var(--accent); padding:.7rem 1rem; margin:1rem 0; border-radius:0 8px 8px 0; }
.message.problem { border-color:var(--warn); }
button, .button { display:inline-block; font:inherit; font-size:.95rem; min-height:2.6rem; padding:.45rem 1rem; cursor:pointer;
  border:1px solid var(--accent); border-radius:8px; background:var(--accent); color:var(--on); text-decoration:none; }
button.quiet, .button.quiet { background:none; color:var(--accent); border-color:var(--line); }
input[type=text] { display:block; width:100%; } input[type=number] { display:block; width:9rem; }
.row details[open] { flex-basis:100%; }
input[type=file], input[type=datetime-local], input[type=number], input[type=text] { font:inherit; max-width:100%; min-height:2.6rem; padding:.4rem; border:1px solid var(--line);
  border-radius:8px; background:var(--bg); color:var(--fg); }
textarea { display:block; width:100%; min-height:9rem; font:inherit; padding:.6rem; border:1px solid var(--line); border-radius:8px; background:var(--bg); color:var(--fg); }
fieldset { border:0; padding:0; margin:0 0 .8rem; } legend { padding:0; }
.code { min-height:20rem; font:.85rem/1.5 ui-monospace,Consolas,Menlo,monospace; }
.choice { display:flex; align-items:baseline; gap:.6rem; padding:.45rem 0; }
input[type=file] { display:block; width:100%; margin:.5rem 0 .8rem; }
form.row, .row { display:flex; flex-wrap:wrap; align-items:center; gap:.5rem; margin:.6rem 0; }
pre { background:var(--card); border:1px solid var(--line); border-radius:8px; padding:.8rem; margin:.5rem 0;
      font:.85rem/1.5 ui-monospace,Consolas,Menlo,monospace; white-space:pre-wrap; overflow-wrap:anywhere; }
.scroll { overflow-x:auto; margin:.8rem 0; }
table { border-collapse:collapse; width:100%; font-size:.92rem; }
th,td { text-align:left; padding:.5rem .6rem; border-bottom:1px solid var(--line); vertical-align:top; }
th { color:var(--muted); font-weight:600; font-size:.82rem; }
.grid td, .grid th { white-space:nowrap; }
.grid th:first-child, .grid td:first-child { position:sticky; left:0; background:var(--bg); }
.grid td a { text-decoration:none; }
.bars td { border:0; padding:.2rem .6rem .2rem 0; vertical-align:middle; }
.bars td:first-child { width:45%; overflow-wrap:anywhere; } .bars td:last-child { width:7rem; padding-right:0; }
progress { display:block; width:100%; height:.8rem; appearance:none; border:0; border-radius:3px; overflow:hidden; background:var(--card); }
progress::-webkit-progress-bar { background:var(--card); }
progress::-webkit-progress-value { background:var(--accent); } progress::-moz-progress-bar { background:var(--accent); }
.talk { border-left:3px solid var(--line); padding:.1rem 0 .1rem .8rem; margin:.7rem 0; }
.talk b { display:block; font-size:.82rem; color:var(--muted); } .talk p { margin:0 0 .6rem; }
.talk.asks { border-color:var(--accent); } .talk + form textarea, form.reply textarea { min-height:5rem; }
.said { white-space:pre-wrap; overflow-wrap:anywhere; }
.tag { font-size:.78rem; }
footer { border-top:1px solid var(--line); margin-top:3rem; padding-top:.8rem; color:var(--muted); font-size:.76rem; line-height:1.45; }
`;

/** The only script: a Copy button, closing the course list by clicking elsewhere, and reloading while answers are checked. */
export const SCRIPT = `
document.querySelectorAll('button[data-copy]').forEach(function (button) {
  button.hidden = false;
  button.addEventListener('click', function () {
    navigator.clipboard.writeText(document.getElementById(button.dataset.copy).textContent).then(function () {
      button.textContent = 'Copied';
    });
  });
});
document.addEventListener('click', function (event) {
  document.querySelectorAll('details.courses[open]').forEach(function (list) {
    if (!list.contains(event.target)) list.open = false;
  });
});
if (document.querySelector('[data-waiting]')) setInterval(function () {
  var busy = document.activeElement && /^(TEXTAREA|INPUT)$/.test(document.activeElement.tagName);
  document.querySelectorAll('textarea, input[type=file]').forEach(function (field) { if (field.value) busy = true; });
  if (!busy && !document.hidden) location.reload();
}, 4000);
`;

export function page(p: { title: string; body: Html; nav?: Html }): string {
    return '<!doctype html>\n' + html`<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${p.title}</title>
<link rel="stylesheet" href="/portal/portal.css">
</head><body><div class="wrap">
${p.nav}
${p.body}
<footer>This portal stores your submissions and the questions you ask the tutor. Your instructors can read both, together with your name.
Claude, an AI model, reads your homework answers, without being told your name, and asks you about them. This decides whether an exercise is accepted, and your instructors can change the decision.
Feedback is anonymous unless you add your name, and anonymous comments are summarized by Claude, an AI model, before staff read them. Your questions to the tutor are never used for grading.</footer>
</div><script src="/portal/portal.js"></script></body></html>`.value;
}
