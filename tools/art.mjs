#!/usr/bin/env node
// Draws the README artwork in docs/assets/, each picture in a dark and a
// light version from one source.
//
//   node tools/art.mjs
//
// Keep versions and counts out of these pictures, so they don't go stale.
// Brand icons are single paths from Simple Icons (CC0) in art-icons.json.
// No dependencies; Node 18+.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, "../docs/assets");
const SANS = `-apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif`;
const MONO = `ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`;

const icon = (name, x, y, size, color) => {
  const t = `transform="translate(${x} ${y}) scale(${size / 24})"`;
  if (brand[name]) return `<path ${t} fill="${color}" d="${brand[name]}"/>`;
  if (!glyphs[name]) throw new Error(`no icon: ${name}`);
  return `<path ${t} fill="none" stroke="${color}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" d="${glyphs[name]}"/>`;
};
const text = (x, y, s, { size = 16, fill, weight = 400, font = SANS, anchor = "start", extra = "" }) =>
  `<text x="${x}" y="${y}" font-family="${font}" font-size="${size}" font-weight="${weight}" fill="${fill}" text-anchor="${anchor}"${extra}>${s}</text>`;

const frame = (t, w, h, label, body, defs = "", css = "") => `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" role="img" aria-label="${label}">
<defs>
<linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${t.bg0}"/><stop offset="1" stop-color="${t.bg1}"/></linearGradient>
<linearGradient id="accent"><stop offset="0" stop-color="${t.accent}"/><stop offset="1" stop-color="${t.accent2}"/></linearGradient>
<radialGradient id="glow"><stop offset="0" stop-color="${t.accent}" stop-opacity="${t.glow}"/><stop offset="1" stop-color="${t.accent}" stop-opacity="0"/></radialGradient>
<clipPath id="clip"><rect width="${w}" height="${h}" rx="20"/></clipPath>
${defs}
</defs>
<style>
.flow{stroke-dasharray:7 7;animation:flow 1.1s linear infinite}
@keyframes flow{to{stroke-dashoffset:-14}}
${css}
@media (prefers-reduced-motion:reduce){*{animation:none!important}}
</style>
<g clip-path="url(#clip)">
<rect width="${w}" height="${h}" fill="url(#bg)"/>
${body}
</g>
<rect x=".75" y=".75" width="${w - 1.5}" height="${h - 1.5}" rx="19.5" fill="none" stroke="${t.edge}" stroke-width="1.5"/>
</svg>
`;

// Arrow heads are drawn, not markers, so each keeps its line's colour.
const head = (x, y, dir, c) =>
  `<path transform="translate(${x} ${y}) rotate(${{ right: 0, down: 90, left: 180, up: 270 }[dir]})" d="M0 0-10-5.5V5.5z" fill="${c}"/>`;
const line = (d, c, extra = "") => `<path class="flow" d="${d}" fill="none" stroke="${c}" stroke-width="2.2"${extra}/>`;
const pill = (cx, cy, s, c, t) => {
  const w = s.length * 7.9 + 22;
  return `<rect x="${cx - w / 2}" y="${cy - 13}" width="${w}" height="26" rx="13" fill="${t.card}" stroke="${c}" stroke-opacity=".6"/>` +
    text(cx, cy + 4.5, s, { size: 13, fill: c, font: MONO, anchor: "middle" });
};
const card = (t, x, y, w, h, stroke = t.stroke) =>
  `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="14" fill="${t.card}" stroke="${stroke}" stroke-width="1.5"/>`;
// Card with an icon, a title and a second line.
const node = (t, x, y, w, h, ic, title, sub, c) => card(t, x, y, w, h) +
  `<rect x="${x + 14}" y="${y + h / 2 - 20}" width="40" height="40" rx="10" fill="${c}" fill-opacity=".15"/>` +
  icon(ic, x + 23, y + h / 2 - 11, 22, c) +
  text(x + 66, y + h / 2 - 3, title, { size: 17, weight: 650, fill: t.text }) +
  text(x + 66, y + h / 2 + 18, sub, { size: 13.5, fill: t.sub });
const zone = (t, x, y, w, h, ic, name, c) =>
  `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="18" fill="${c}" fill-opacity=".045" stroke="${c}" stroke-opacity=".5" stroke-width="1.5"/>` +
  icon(ic, x + 18, y + 15, 20, c) + text(x + 48, y + 31, name, { size: 17, weight: 700, fill: c });
const title = (t, name, tagline, small, y = 0) =>
  text(74, 238 + y, name, { size: 86, weight: 780, fill: t.text, extra: ` letter-spacing="-2.5"` }) +
  `<rect x="79" y="${259 + y}" width="112" height="5" rx="2.5" fill="url(#accent)"/>` +
  tagline.map((s, i) => text(78, 302 + y + i * 32, s, { size: 25, weight: 500, fill: t.text })).join("") +
  text(78, 302 + y + tagline.length * 32, small, { size: 15, fill: t.sub, font: MONO });

const brand = JSON.parse(readFileSync(join(here, "art-icons.json"), "utf8"));
const themes = {
  dark: {
    bg0: "#000a14", bg1: "#04233d", card: "#0a1420", tile: "#121f2e", stroke: "#24425c", edge: "#17324a",
    text: "#f2f8fd", sub: "#a9c3d8", mute: "#7f9bb2",
    accent: "#1fa8f0", accent2: "#5ee3ff", accentText: "#5cc4ff", violet: "#c4b5fd", green: "#86efac", ink: "#000a14", glow: 0.3,
  },
  light: {
    bg0: "#f9fdff", bg1: "#e2f1fb", card: "#ffffff", tile: "#f1f8fd", stroke: "#bcd6e8", edge: "#cfe2ef",
    text: "#0b2033", sub: "#42607a", mute: "#567188",
    accent: "#0a8fd6", accent2: "#19bfe8", accentText: "#0767a0", violet: "#6440d6", green: "#0d7a4b", ink: "#ffffff", glow: 0.22,
  },
};
const glyphs = {
  peers: "M9 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7zM2.5 20c.4-4 3-6 6.5-6s6.1 2 6.5 6M16 4.5a3.5 3.5 0 0 1 0 6.5M18 14.5c2 .8 3.2 2.6 3.5 5.5",
  chat: "M4 5h16v11H11l-4 4v-4H4z",
  pen: "M4 20l1-4L16 5l3 3L8 19z",
  moon: "M20 14.5A8.5 8.5 0 0 1 9.5 4 8.5 8.5 0 1 0 20 14.5z",
  search: "M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14zM16 16l5 5",
  browser: "M3 5h18v14H3zM3 9.5h18M6 7.2h.01M9 7.2h.01",
  shield: "M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6zM8.5 12l2.5 2.5 4.5-5",
  trash: "M4 7h16M9 7V4h6v3M6.5 7l1 13h9l1-13M10 11v5M14 11v5",
  memory: "M12 4a4 4 0 0 0-7 3 4 4 0 0 0-1 6 4 4 0 0 0 3 6 3 3 0 0 0 5 0zM12 4a4 4 0 0 1 7 3 4 4 0 0 1 1 6 4 4 0 0 1-3 6 3 3 0 0 1-5 0zM12 4v15",
  logs: "M5 6h14M5 10h10M5 14h14M5 18h8",
  export: "M12 4v11M7.5 10.5 12 15l4.5-4.5M4 15v5h16v-5",
  settings: "M4 7h9M17 7h3M15 9.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5zM4 17h3M11 17h9M9 19.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5z",
};
// The sombrero, traced from static/icon.svg.
const HAT = "M40 200C80 185 140 185 170 185C180 100 210 60 250 60C290 60 320 100 330 185C360 185 420 185 460 200C470 230 350 245 250 245C150 245 30 230 40 200Z";
const rows = [
  [225, [60, 100, 140, 180, 220, 250, 280, 320, 360, 400, 440]], [195, [75, 125, 170, 210, 250, 290, 330, 375, 425]],
  [150, [190, 220, 250, 280, 310]], [110, [210, 250, 290]], [75, [230, 250, 270]],
];
const hat = (t, x, y, s) => {
  const mesh = rows.slice(1).flatMap(([y2, up], i) => {
    const [y1, down] = rows[i];
    return down.flatMap((x1) => [...up].sort((p, q) => Math.abs(p - x1) - Math.abs(q - x1)).slice(0, 2).map((x2) => `M${x1} ${y1}L${x2} ${y2}`));
  }).join("") + rows.map(([yy, xs]) => `M${xs[0]} ${yy}H${xs.at(-1)}`).join("");
  return `<g transform="translate(${x} ${y}) scale(${s})"><clipPath id="hat"><path d="${HAT}"/></clipPath>
<path d="${HAT}" fill="${t.accent}" fill-opacity=".08"/>
<g clip-path="url(#hat)"><path d="${mesh}" fill="none" stroke="${t.accent}" stroke-opacity=".5" stroke-width="1.6"/>
${rows.flatMap(([yy, xs], r) => xs.map((xx, i) => `<circle class="node" style="animation-delay:${((r * 0.5 + i * 0.27) % 4).toFixed(2)}s" cx="${xx}" cy="${yy}" r="4" fill="${t.accent2}"/>`)).join("")}</g>
<path d="${HAT}" fill="none" stroke="url(#accent)" stroke-width="5" stroke-linejoin="round"/></g>`;
};

// The names and memories are the made-up ones in the screenshot.
function hero(t) {
  const X = 580, Y = 46, W = 576, H = 348, a = t.accentText;
  const nav = [["peers", "Peers"], ["chat", "Chat"], ["pen", "Conclusions"], ["moon", "Dreams"], ["search", "Search"]];
  const facts = ["Likes short answers with sources", "Travels by train when possible", "Reviews tasks on Fridays"];
  const body = `
<circle cx="230" cy="110" r="340" fill="url(#glow)"/>
${hat(t, 58, 14, 0.5)}
${title(t, "Hombre", ["See what your Honcho", "server remembers."], "self-hosted · browse · chat · manage", 8)}
<rect x="${X}" y="${Y}" width="${W}" height="${H}" rx="18" fill="${t.card}" stroke="${t.stroke}" stroke-width="1.5"/>
<path d="M${X + 158} ${Y}V${Y + H}M${X + 158} ${Y + 52}H${X + W}" stroke="${t.stroke}" stroke-width="1.3"/>
${text(X + 20, Y + 33, "home", { size: 13, fill: t.mute, font: MONO })}
<rect x="${X + 10}" y="${Y + 50}" width="138" height="38" rx="9" fill="${t.accent}" fill-opacity=".17"/>
${nav.map(([ic, n], i) => icon(ic, X + 22, Y + 59 + i * 46, 20, i ? t.sub : a) + text(X + 52, Y + 74 + i * 46, n, { size: 14.5, weight: i ? 400 : 650, fill: i ? t.sub : t.text })).join("\n")}
<circle cx="${X + 28}" cy="${Y + H - 26}" r="5" fill="${t.green}"/>${text(X + 42, Y + H - 21, "Connected", { size: 13.5, fill: t.sub })}
${text(X + 180, Y + 33, "maya", { size: 19, weight: 700, fill: t.text, font: MONO })}
${pill(X + W - 72, Y + 27, "peer card", a, t)}
${facts.map((f, i) => `<g class="fact" style="animation-delay:${i * 0.7}s"><rect x="${X + 178}" y="${Y + 70 + i * 48}" width="${W - 198}" height="39" rx="9" fill="${t.tile}" stroke="${t.stroke}"/>${text(X + 194, Y + 95 + i * 48, f, { size: 15, fill: t.text })}</g>`).join("\n")}
<rect x="${X + 270}" y="${Y + 226}" width="${W - 290}" height="40" rx="12" fill="${t.accent}" fill-opacity=".2"/>
${text(X + W - 36, Y + 251, "How should I plan a trip for Maya?", { size: 14.5, fill: t.text, anchor: "end" })}
<rect x="${X + 178}" y="${Y + 280}" width="276" height="46" rx="12" fill="${t.tile}" stroke="${t.stroke}"/>
${icon("memory", X + 190, Y + 292, 22, a)}${text(X + 222, Y + 308, "By train, with links to sources.", { size: 14.5, fill: t.text })}`;
  return frame(t, 1200, 440, "Hombre: see what your Honcho server remembers. A peer's card with made-up memories, and a question answered from them", body, "",
    `.node{animation:node 4s ease-in-out infinite}@keyframes node{50%{opacity:.25}}
.fact{animation:fact 7s ease-in-out infinite}@keyframes fact{0%,100%{opacity:1}12%{opacity:.55}24%{opacity:1}}`);
}

function map(t) {
  const { accentText: a, violet: v } = t;
  const part = (x, y, ic, s) => `<rect x="${x}" y="${y}" width="164" height="50" rx="11" fill="${t.card}" stroke="${t.stroke}" stroke-width="1.5"/>` + icon(ic, x + 14, y + 14, 22, a) + text(x + 46, y + 31, s, { size: 15, weight: 550, fill: t.text });
  const body = `
${node(t, 28, 122, 212, 80, "browser", "Browser", "plain JavaScript", a)}
${line("M240 162H384", a)}${head(394, 162, "right", a)}${pill(314, 162, "/api/*", a, t)}
${zone(t, 396, 28, 384, 268, "fastapi", "Hombre", a)}
${text(760, 59, "port 5000", { size: 13, fill: t.sub, font: MONO, anchor: "end" })}
${part(414, 80, "shield", "Login, roles")}${part(598, 80, "settings", "Settings")}
${part(414, 146, "export", "Export, import")}${part(598, 146, "trash", "Trash")}
${part(414, 212, "logs", "Logs")}${part(598, 212, "chat", "Pass-through")}
${line("M780 122H938", a)}${head(948, 122, "right", a)}${pill(860, 122, "/v3/*", a, t)}
${node(t, 950, 82, 222, 80, "memory", "Honcho", "your server, port 8000", a)}
${line("M780 246H938", v)}${head(948, 246, "right", v)}${pill(860, 246, "optional", v, t)}
${node(t, 950, 206, 222, 80, "supabase", "Supabase", "users and trash", v)}`;
  return frame(t, 1200, 324, "How it works: the browser calls Hombre's API on port 5000. Hombre answers login, settings, export, trash and logs itself, passes the rest to Honcho on port 8000, and can use Supabase for users and trash", body);
}
const pictures = { hero, map };

mkdirSync(out, { recursive: true });
for (const [name, t] of Object.entries(themes))
  for (const [file, draw] of Object.entries(pictures)) writeFileSync(join(out, `${file}-${name}.svg`), draw(t));
console.log("drew docs/assets/");
