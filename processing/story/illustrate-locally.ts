import { createHash } from "node:crypto";
import type { StoryCharacter, StoryScene } from "./contract.ts";

const palette = ["#126958", "#574595", "#a53c48", "#2b5e9c", "#92531e"];
const clothing = {
  green: "#126958", purple: "#574595", red: "#a53c48", blue: "#2b5e9c",
  orange: "#92531e", yellow: "#ab792a", black: "#303347", white: "#ebecf2",
};
const shade = (seed: string) => createHash("sha256").update(seed).digest()[0] % palette.length;
const svg = (width: number, height: number, body: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${body}</svg>\n`;

export function illustrateCharacter(character: StoryCharacter) {
  const appearance = character.appearance.text.toLowerCase();
  const outfit = Object.entries(clothing).find(([color]) =>
    new RegExp(`\\b${color}\\s+(?:shirt|sweater|jacket|hoodie|blouse|top)\\b`).test(appearance),
  )?.[1] ?? palette[shade(appearance)];
  const hair = /\b(blond|blonde|golden)\b/.test(appearance) ? "#916235" :
    /\b(gray|grey|silver|white)\s+hair\b/.test(appearance) ? "#76768b" : "#29243b";
  const skin = /\b(dark skin|deep brown skin)\b/.test(appearance) ? "#9a6049" : "#cf9070";
  const longHair = /\b(long|shoulder-length)\s+(?:\w+\s+)?hair\b/.test(appearance);
  return svg(320, 390, `
    ${longHair ? `<path d="M79 230V126a80 91 0 0 1 162 0v104z" fill="${hair}"/>` : ""}
    <path d="M25 388v-45c0-63 47-106 135-106s135 43 135 106v45z" fill="${outfit}"/>
    <path d="M118 241q42 55 84 0l-10-49h-64z" fill="${skin}"/>
    <circle cx="82" cy="148" r="15" fill="${skin}"/><circle cx="238" cy="148" r="15" fill="${skin}"/>
    <path d="M82 111c0-53 32-83 78-83s78 30 78 83v44c0 57-44 82-78 82s-78-25-78-82z" fill="${skin}"/>
    <path d="M78 135V106c0-65 48-86 84-86 56 0 82 39 82 92v20c-20-11-36-36-40-53-30 28-79 43-126 39z" fill="${hair}"/>
    <path d="M115 132q10-7 22-2m46 0q12-5 22 2m-59 57q14 11 28 0" fill="none" stroke="#30263d" stroke-width="5" stroke-linecap="round"/>
    <circle cx="127" cy="151" r="5" fill="#30263d"/><circle cx="193" cy="151" r="5" fill="#30263d"/>
    ${/\b(glasses|spectacles)\b/.test(appearance) ? '<path d="M102 140h50v12a22 22 0 0 1-50 0zm66 0h50v12a22 22 0 0 1-50 0zm-16 5h16" fill="none" stroke="#30263d" stroke-width="4"/>' : ""}
    <path d="M54 388v-34m212 34v-34" stroke="#22203b" stroke-opacity=".25" stroke-width="5" stroke-linecap="round"/>
  `);
}

export function illustrateScene(reference: string, scene: StoryScene, phase: "intro" | "outro") {
  const accent = palette[shade(scene.visualDescription)];
  const outro = phase === "outro";
  const outdoors = /\b(outdoors|garden|park|outside)\b/i.test(scene.visualDescription);
  const portrait = Buffer.from(reference).toString("base64");
  // Keep the canonical drawing intact while varying the scene's setting and composition.
  return svg(1280, 720, `
    <rect width="1280" height="720" fill="${outro ? "#f2ede1" : "#e9eef6"}"/>
    <circle cx="${outro ? 1030 : 265}" cy="228" r="280" fill="${accent}" opacity=".1"/>
    ${outdoors
      ? `<circle cx="680" cy="160" r="63" fill="#e8c27b"/><path d="M0 540Q250 290 510 525T1280 510V720H0Z" fill="${accent}" opacity=".22"/>`
      : `<rect x="${outro ? 735 : 166}" y="100" width="379" height="324" rx="36" fill="#fff" opacity=".68"/>
         <path d="M${outro ? 922 : 353} 120v285m-170-141h340" stroke="${accent}" stroke-opacity=".22" stroke-width="7"/>`}
    <ellipse cx="${outro ? 525 : 770}" cy="623" rx="260" ry="45" fill="#30263d" opacity=".12"/>
    <image x="${outro ? 318 : 565}" y="156" width="410" height="500" xlink:href="data:image/svg+xml;base64,${portrait}"/>
    ${outdoors ? "" : `
      <rect x="${outro ? 229 : 474}" y="570" width="587" height="41" rx="20" fill="${accent}"/>
      <path d="M0 0h143l-18 103H18z" fill="#b1bcd1" transform="translate(${outro ? 319 : 559} 466)"/>`}
  `);
}
