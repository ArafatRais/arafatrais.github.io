"use client";

import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import type { Deck } from "./pptx";
import { OFFICE_FONTS_CSS, SlideView } from "./SlideView";

/**
 * Draws finished slides (every animation played) onto canvases, for export.
 *
 * Each slide is rendered by the same SlideView the board uses, serialised into
 * an SVG <foreignObject> and drawn as an image. An SVG image can't fetch
 * anything, so pictures and fonts are inlined as data URLs first.
 */
export async function createSlideRasterizer(deck: Deck, pixelWidth: number) {
  const pixelHeight = Math.round((pixelWidth * deck.height) / deck.width);
  const [css, pictures] = await Promise.all([collectCss(), inlinePictures(deck)]);

  const host = window.document.createElement("div");
  host.setAttribute("aria-hidden", "true");
  host.style.cssText = `position:fixed;left:-100000px;top:0;width:${pixelWidth}px;pointer-events:none;`;
  window.document.body.appendChild(host);
  const root = createRoot(host);

  const draw = async (index: number) => {
    const slide = deck.slides[index];
    flushSync(() => {
      root.render(createElement(SlideView, { deck, slide, step: Infinity, animate: false }));
    });
    const view = host.querySelector(".slide-view");
    if (!view) throw new Error("Slide did not render");

    const wrapper = window.document.createElement("div");
    wrapper.style.cssText = `width:${pixelWidth}px;height:${pixelHeight}px;overflow:hidden;`;
    const style = window.document.createElement("style");
    style.textContent = css;
    wrapper.append(style, view.cloneNode(true));
    let markup = new XMLSerializer().serializeToString(wrapper);
    for (const [url, data] of pictures) markup = markup.split(url).join(data);

    const svg =
      `<svg xmlns="http://www.w3.org/2000/svg" width="${pixelWidth}" height="${pixelHeight}">` +
      `<foreignObject x="0" y="0" width="100%" height="100%">${markup}</foreignObject></svg>`;
    const image = new window.Image();
    image.width = pixelWidth;
    image.height = pixelHeight;
    image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
    await image.decode();

    const canvas = window.document.createElement("canvas");
    canvas.width = pixelWidth;
    canvas.height = pixelHeight;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Canvas is unavailable");
    context.fillStyle = "#fff";
    context.fillRect(0, 0, pixelWidth, pixelHeight);
    context.drawImage(image, 0, 0, pixelWidth, pixelHeight);
    return { canvas, context };
  };

  const dispose = () => {
    root.unmount();
    host.remove();
  };

  return { draw, dispose, pixelWidth, pixelHeight };
}

let fontCssCache: Promise<string> | null = null;

/** The slide stylesheet rules plus the Office stand-in fonts, fully inlined. */
async function collectCss() {
  const rules: string[] = [];
  for (const sheet of Array.from(window.document.styleSheets)) {
    let list: CSSRuleList;
    try {
      list = sheet.cssRules;
    } catch {
      continue; // Cross-origin sheet (the font CSS); fetched below instead.
    }
    for (const rule of Array.from(list)) {
      if (/slide-view|sv-/.test(rule.cssText)) rules.push(rule.cssText);
    }
  }
  fontCssCache ??= inlineFonts().catch(() => {
    fontCssCache = null;
    return "";
  });
  return `${await fontCssCache}\n${rules.join("\n")}`;
}

async function inlineFonts() {
  const response = await fetch(OFFICE_FONTS_CSS);
  if (!response.ok) return "";
  let css = await response.text();
  // Keep only the Latin subsets: they cover the text slides use.
  css = css
    .split(/(?=\/\*)/)
    .filter((block) => !/\/\*\s*(cyrillic|greek|vietnamese)/.test(block))
    .join("");
  const urls = Array.from(new Set(Array.from(css.matchAll(/url\((https:[^)]+)\)/g), (match) => match[1])));
  const inlined = await Promise.all(urls.map(async (url) => [url, await toDataUrl(url)] as const));
  for (const [url, data] of inlined) css = css.split(url).join(data);
  return css;
}

async function inlinePictures(deck: Deck) {
  const urls = Array.from(new Set(deck.urls));
  return Promise.all(urls.map(async (url) => [url, await toDataUrl(url)] as const));
}

async function toDataUrl(url: string) {
  const blob = await (await fetch(url)).blob();
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}
