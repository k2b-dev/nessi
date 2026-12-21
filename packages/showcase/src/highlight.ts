import { createHighlighterCoreSync } from "shiki/core";
import { createJavaScriptRegexEngine } from "shiki/engine/javascript";

import json from "@shikijs/langs/json";
import light from "@shikijs/themes/github-light";
import dark from "@shikijs/themes/github-dark";
const highlighter = createHighlighterCoreSync({
  engine: createJavaScriptRegexEngine(),
  themes: [light, dark],
  langs: [json],
});
export async function paint(code: string, lang: "json" | "html" = "json") {
  const themes = { light: "github-light", dark: "github-dark" };
  if (lang === "html") {
    // The HTML grammar includes the languages embedded in style and script tags.
    await highlighter.loadLanguage(import("@shikijs/langs/html"));
    return highlighter.codeToHtml(code, { lang, themes, tabindex: false });
  }
  const lines = code.split("\n");
  return highlighter.codeToHtml(code, {
    lang,
    themes,
    transformers: [
      {
        line(node, number) {
          // Hang wrapped text under the value without changing the JSON copied from the page.
          const prefix = lines[number - 1].match(/^ *"[^"]+": /)?.[0];
          if (prefix) node.properties.style = `--prefix:${prefix.length}ch`;
        },
      },
    ],
  });
}
