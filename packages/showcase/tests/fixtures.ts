import type { Catalog } from "../models";
export const catalog: Catalog = {
  chat: [
    {
      id: "vision",
      name: "Vision",
      limits: { window: 8192, output: 1024, tools: true, json: true, vision: true },
    },
    { id: "text", name: "Text" },
  ],
  decision: [{ id: "choose", name: "Choose" }],
  audio: [{ id: "dictate", name: "Dictate" }],
};
