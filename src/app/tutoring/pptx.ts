/*
 * A small PowerPoint (.pptx) reader for the tutoring board.
 *
 * It turns a deck into a plain model that SlideView draws with HTML and SVG:
 * slides, their layout and master decorations, shapes, text, pictures,
 * tables and groups, plus each slide's click-by-click animation sequence.
 * Every shape keeps its PowerPoint id so animations can target it (and its
 * individual paragraphs, for bullet-by-bullet builds).
 *
 * All positions and sizes stay in EMU (English Metric Units, 914400 per
 * inch) in the slide's own coordinates; the renderer scales them to the
 * slide's width. Nothing is uploaded anywhere: the file is read in the
 * browser.
 */
import { unzipSync } from "fflate";

export const EMU_PER_PT = 12700;

export type Box = { x: number; y: number; w: number; h: number };

export type Paint =
  | { kind: "solid"; color: string }
  | { kind: "gradient"; angle: number; radial: boolean; stops: { pos: number; color: string }[] }
  | { kind: "image"; src: string };

export type LineStyle = {
  color: string;
  width: number; // EMU
  dash: string | null; // SVG dasharray, in multiples of the line width
  head: string | null; // arrowhead at the start
  tail: string | null; // arrowhead at the end
};

export type Run = {
  text: string;
  br?: boolean;
  size: number; // hundredths of a point
  bold: boolean;
  italic: boolean;
  underline: boolean;
  strike: boolean;
  color: string | null;
  font: string | null;
  baseline: number; // percent; positive = superscript
  caps: boolean;
  spacing: number; // hundredths of a point
  highlight: string | null;
};

export type Bullet =
  | { kind: "char"; char: string; color: string | null; sizePct: number; font: string | null }
  | { kind: "number"; scheme: string; startAt: number; color: string | null; sizePct: number };

export type Paragraph = {
  index: number;
  align: "left" | "center" | "right" | "justify";
  level: number;
  marL: number; // EMU
  indent: number; // EMU
  spaceBefore: Spacing;
  spaceAfter: Spacing;
  lineSpacing: Spacing | null;
  bullet: Bullet | null;
  runs: Run[];
  endSize: number;
  /** For automatic numbering: the number this paragraph shows. */
  number?: number;
};

export type Spacing = { pct?: number; pts?: number };

export type TextBody = {
  insets: [number, number, number, number]; // l, t, r, b in EMU
  anchor: "t" | "ctr" | "b";
  wrap: boolean;
  fontScale: number; // 1 = 100%
  lineReduction: number; // 0..1
  vertical: boolean;
  paragraphs: Paragraph[];
};

export type Geometry =
  | { kind: "preset"; name: string; adj: Record<string, number> }
  | { kind: "custom"; paths: CustomPath[] };

/** Path commands in the path's own units (w × h); the renderer scales them. */
export type CustomPath = {
  w: number;
  h: number;
  commands: [string, ...number[]][];
  fill: boolean;
  stroke: boolean;
};

export type TableCell = {
  text: TextBody | null;
  fill: Paint | null;
  colSpan: number;
  rowSpan: number;
  merged: boolean;
  borders: { l: LineStyle | null; r: LineStyle | null; t: LineStyle | null; b: LineStyle | null };
};

export type TableModel = {
  columns: number[]; // EMU widths
  rows: { height: number; cells: TableCell[] }[];
};

export type SlideElement = {
  key: string; // shape id on slides; prefixed for layout/master decorations
  kind: "shape" | "image" | "group" | "table" | "placeholder-chart";
  name: string;
  box: Box; // absolute, in slide EMU
  rotation: number; // degrees
  flipH: boolean;
  flipV: boolean;
  geometry: Geometry | null;
  fill: Paint | null;
  line: LineStyle | null;
  text: TextBody | null;
  image: { src: string; crop: { l: number; t: number; r: number; b: number } | null } | null;
  children: SlideElement[];
  table: TableModel | null;
};

export type AnimationEffect = {
  target: string; // shape id, or `${id}#${paragraph}`
  presetClass: "entr" | "exit" | "emph" | "path" | "other";
  presetId: number;
  subtype: number;
  start: number; // ms from the start of its step
  duration: number; // ms
};

/** Step 0 plays as the slide appears; each later step is one click. */
export type AnimationStep = AnimationEffect[];

export type SlideModel = {
  number: number;
  background: Paint | null;
  elements: SlideElement[];
  steps: AnimationStep[];
  /** Targets that start hidden because their first effect is an entrance. */
  initiallyHidden: string[];
};

export type Deck = {
  width: number; // EMU
  height: number; // EMU
  slides: SlideModel[];
  /** Blob URLs to revoke when the deck is closed. */
  urls: string[];
};

/* ------------------------------------------------------------------ XML */

const kids = (element: Element | null | undefined, name?: string): Element[] =>
  element ? Array.from(element.children).filter((child) => !name || child.localName === name) : [];
const kid = (element: Element | null | undefined, name: string): Element | null =>
  element ? Array.from(element.children).find((child) => child.localName === name) ?? null : null;
const path = (element: Element | null | undefined, ...names: string[]): Element | null => {
  let current: Element | null | undefined = element;
  for (const name of names) {
    current = kid(current, name);
    if (!current) return null;
  }
  return current ?? null;
};
const attr = (element: Element | null | undefined, name: string): string | null => {
  if (!element) return null;
  const direct = element.getAttribute(name);
  if (direct !== null) return direct;
  // Match a prefixed attribute (r:embed, r:id …) whatever its prefix is.
  for (const attribute of Array.from(element.attributes)) {
    if (attribute.localName === name || attribute.name.endsWith(`:${name}`)) return attribute.value;
  }
  return null;
};
const num = (element: Element | null | undefined, name: string, fallback: number): number => {
  const value = attr(element, name);
  if (value === null) return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};
const descendants = (element: Element | null | undefined, name: string): Element[] =>
  element ? Array.from(element.getElementsByTagName("*")).filter((child) => child.localName === name) : [];

/* --------------------------------------------------------------- Package */

type Part = { path: string; xml: Document; rels: Map<string, { target: string; type: string }> };

class PackageReader {
  private files: Record<string, Uint8Array>;
  private decoder = new TextDecoder();
  private parts = new Map<string, Part | null>();
  private media = new Map<string, string | null>();
  readonly urls: string[] = [];

  constructor(files: Record<string, Uint8Array>) {
    this.files = files;
  }

  part(partPath: string): Part | null {
    if (this.parts.has(partPath)) return this.parts.get(partPath) ?? null;
    const bytes = this.files[partPath];
    let part: Part | null = null;
    if (bytes) {
      const xml = new DOMParser().parseFromString(this.decoder.decode(bytes), "application/xml");
      part = { path: partPath, xml, rels: this.relsFor(partPath) };
    }
    this.parts.set(partPath, part);
    return part;
  }

  private relsFor(partPath: string) {
    const slash = partPath.lastIndexOf("/");
    const relsPath = `${partPath.slice(0, slash)}/_rels/${partPath.slice(slash + 1)}.rels`;
    const rels = new Map<string, { target: string; type: string }>();
    const bytes = this.files[relsPath];
    if (!bytes) return rels;
    const xml = new DOMParser().parseFromString(this.decoder.decode(bytes), "application/xml");
    for (const rel of descendants(xml.documentElement, "Relationship")) {
      const id = rel.getAttribute("Id");
      const target = rel.getAttribute("Target");
      if (!id || !target) continue;
      const external = rel.getAttribute("TargetMode") === "External";
      rels.set(id, {
        target: external ? target : resolvePath(partPath, target),
        type: rel.getAttribute("Type") ?? "",
      });
    }
    return rels;
  }

  /** A blob URL for a picture, or null for formats a browser cannot show (EMF, WMF). */
  mediaUrl(mediaPath: string): string | null {
    if (this.media.has(mediaPath)) return this.media.get(mediaPath) ?? null;
    const bytes = this.files[mediaPath];
    const extension = mediaPath.split(".").pop()?.toLowerCase() ?? "";
    const types: Record<string, string> = {
      png: "image/png",
      jpg: "image/jpeg",
      jpeg: "image/jpeg",
      jpe: "image/jpeg",
      gif: "image/gif",
      bmp: "image/bmp",
      svg: "image/svg+xml",
      webp: "image/webp",
      tif: "image/tiff",
      tiff: "image/tiff",
    };
    const type = types[extension];
    let url: string | null = null;
    if (bytes && type) {
      url = URL.createObjectURL(new Blob([bytes as BlobPart], { type }));
      this.urls.push(url);
    }
    this.media.set(mediaPath, url);
    return url;
  }
}

function resolvePath(from: string, target: string) {
  if (target.startsWith("/")) return target.slice(1);
  const base = from.split("/").slice(0, -1);
  for (const piece of target.split("/")) {
    if (piece === "..") base.pop();
    else if (piece !== ".") base.push(piece);
  }
  return base.join("/");
}

/* ---------------------------------------------------------------- Colour */

type Theme = {
  colors: Record<string, string>; // hex without #
  majorFont: string;
  minorFont: string;
  fillStyles: Element[];
  lineStyles: Element[];
  backgroundFills: Element[];
};

type ColorContext = {
  theme: Theme;
  map: Record<string, string>; // bg1 → lt1 …
};

const PRESET_COLORS: Record<string, string> = {
  black: "000000",
  white: "FFFFFF",
  red: "FF0000",
  green: "008000",
  blue: "0000FF",
  yellow: "FFFF00",
  gray: "808080",
  grey: "808080",
  orange: "FFA500",
  purple: "800080",
  darkBlue: "00008B",
  darkRed: "8B0000",
  darkGreen: "006400",
  ltGray: "D3D3D3",
  dkGray: "A9A9A9",
};

function hexToRgb(hex: string): [number, number, number] {
  const clean = hex.replace("#", "").padStart(6, "0").slice(0, 6);
  return [0, 2, 4].map((offset) => parseInt(clean.slice(offset, offset + 2), 16) || 0) as [
    number,
    number,
    number,
  ];
}

function rgbToHsl([r, g, b]: [number, number, number]): [number, number, number] {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = 0;
  if (max === rn) h = (gn - bn) / d + (gn < bn ? 6 : 0);
  else if (max === gn) h = (bn - rn) / d + 2;
  else h = (rn - gn) / d + 4;
  return [h / 6, s, l];
}

function hslToRgb([h, s, l]: [number, number, number]): [number, number, number] {
  if (s === 0) return [l * 255, l * 255, l * 255];
  const hue = (p: number, q: number, t: number) => {
    let tt = t;
    if (tt < 0) tt += 1;
    if (tt > 1) tt -= 1;
    if (tt < 1 / 6) return p + (q - p) * 6 * tt;
    if (tt < 1 / 2) return q;
    if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
    return p;
  };
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  return [hue(p, q, h + 1 / 3) * 255, hue(p, q, h) * 255, hue(p, q, h - 1 / 3) * 255];
}

/** Read the colour inside a fill-like element (srgbClr, schemeClr …) as CSS. */
function readColor(container: Element | null, context: ColorContext, placeholder?: string | null): string | null {
  if (!container) return null;
  const choice = kids(container).find((child) =>
    ["srgbClr", "schemeClr", "sysClr", "prstClr", "scrgbClr", "hslClr"].includes(child.localName),
  );
  if (!choice) return null;
  let hex: string | null = null;
  switch (choice.localName) {
    case "srgbClr":
      hex = attr(choice, "val");
      break;
    case "sysClr":
      hex = attr(choice, "lastClr") ?? (attr(choice, "val") === "window" ? "FFFFFF" : "000000");
      break;
    case "prstClr":
      hex = PRESET_COLORS[attr(choice, "val") ?? ""] ?? "000000";
      break;
    case "scrgbClr": {
      const channel = (name: string) => Math.round((num(choice, name, 0) / 100000) * 255);
      hex = [channel("r"), channel("g"), channel("b")].map((value) => value.toString(16).padStart(2, "0")).join("");
      break;
    }
    case "hslClr": {
      const rgb = hslToRgb([
        num(choice, "hue", 0) / 21600000,
        num(choice, "sat", 0) / 100000,
        num(choice, "lum", 0) / 100000,
      ]);
      hex = rgb.map((value) => Math.round(value).toString(16).padStart(2, "0")).join("");
      break;
    }
    case "schemeClr": {
      const value = attr(choice, "val") ?? "tx1";
      if (value === "phClr") {
        hex = placeholder ?? "000000";
      } else {
        const mapped = context.map[value] ?? value;
        hex = context.theme.colors[mapped] ?? context.theme.colors[value] ?? "000000";
      }
      break;
    }
  }
  if (!hex) return null;
  let [r, g, b] = hexToRgb(hex);
  let alpha = 1;
  for (const modifier of kids(choice)) {
    const value = num(modifier, "val", 100000) / 100000;
    switch (modifier.localName) {
      case "lumMod":
      case "lumOff":
      case "satMod": {
        const [h, s, l] = rgbToHsl([r, g, b]);
        const next: [number, number, number] =
          modifier.localName === "lumMod"
            ? [h, s, l * value]
            : modifier.localName === "lumOff"
              ? [h, s, l + value]
              : [h, Math.min(1, s * value), l];
        next[2] = Math.min(1, Math.max(0, next[2]));
        [r, g, b] = hslToRgb(next);
        break;
      }
      case "tint":
        [r, g, b] = [r, g, b].map((channel) => 255 - (255 - channel) * value) as [number, number, number];
        break;
      case "shade":
        [r, g, b] = [r, g, b].map((channel) => channel * value) as [number, number, number];
        break;
      case "alpha":
        alpha = value;
        break;
    }
  }
  const clamp = (channel: number) => Math.round(Math.min(255, Math.max(0, channel)));
  return alpha >= 0.999
    ? `rgb(${clamp(r)}, ${clamp(g)}, ${clamp(b)})`
    : `rgba(${clamp(r)}, ${clamp(g)}, ${clamp(b)}, ${Math.round(alpha * 1000) / 1000})`;
}

/** The hex value of a colour, for passing on as a theme placeholder colour (phClr). */
function readHex(container: Element | null, context: ColorContext): string | null {
  const css = readColor(container, context);
  if (!css) return null;
  const match = css.match(/\d+(\.\d+)?/g);
  if (!match) return null;
  return match
    .slice(0, 3)
    .map((value) => Number(value).toString(16).padStart(2, "0"))
    .join("");
}

/* ----------------------------------------------------------------- Fills */

type Scope = {
  reader: PackageReader;
  part: Part; // the part whose relationships resolve r:embed
  color: ColorContext;
  slideNumber: number;
};

function readPaint(container: Element | null, scope: Scope, placeholder?: string | null): Paint | null | undefined {
  // undefined = no fill element here (inherit); null = explicitly no fill.
  if (!container) return undefined;
  const fill = kids(container).find((child) =>
    ["noFill", "solidFill", "gradFill", "blipFill", "pattFill", "grpFill"].includes(child.localName),
  );
  if (!fill) return undefined;
  switch (fill.localName) {
    case "noFill":
      return null;
    case "solidFill": {
      const color = readColor(fill, scope.color, placeholder);
      return color ? { kind: "solid", color } : null;
    }
    case "pattFill": {
      const color = readColor(kid(fill, "fgClr"), scope.color, placeholder);
      return color ? { kind: "solid", color } : null;
    }
    case "gradFill": {
      const stops = kids(kid(fill, "gsLst"), "gs")
        .map((stop) => ({ pos: num(stop, "pos", 0) / 1000, color: readColor(stop, scope.color, placeholder) }))
        .filter((stop): stop is { pos: number; color: string } => Boolean(stop.color))
        .sort((left, right) => left.pos - right.pos);
      if (stops.length === 0) return null;
      if (stops.length === 1) return { kind: "solid", color: stops[0].color };
      const linear = kid(fill, "lin");
      const radial = !linear && Boolean(kid(fill, "path"));
      return { kind: "gradient", angle: num(linear, "ang", 0) / 60000, radial, stops };
    }
    case "blipFill": {
      const src = blipUrl(kid(fill, "blip"), scope);
      return src ? { kind: "image", src } : null;
    }
    default:
      return undefined;
  }
}

function blipUrl(blip: Element | null, scope: Scope): string | null {
  if (!blip) return null;
  const id = attr(blip, "embed");
  if (!id) return null;
  const rel = scope.part.rels.get(id);
  if (!rel) return null;
  return scope.reader.mediaUrl(rel.target);
}

const DASHES: Record<string, string> = {
  dash: "4 3",
  sysDash: "3 1",
  dot: "1 1",
  sysDot: "1 1",
  dashDot: "4 3 1 3",
  lgDash: "8 3",
  lgDashDot: "8 3 1 3",
  sysDashDot: "3 1 1 1",
};

function readLine(ln: Element | null, scope: Scope, placeholder?: string | null): LineStyle | null | undefined {
  if (!ln) return undefined;
  const paint = readPaint(ln, scope, placeholder);
  if (paint === null) return null;
  const width = num(ln, "w", 9525);
  const end = (name: string) => {
    const type = attr(kid(ln, name), "type");
    return type && type !== "none" ? type : null;
  };
  return {
    color: paint?.kind === "solid" ? paint.color : paint === undefined ? "" : "rgb(0, 0, 0)",
    width,
    dash: DASHES[attr(kid(ln, "prstDash"), "val") ?? ""] ?? null,
    head: end("headEnd"),
    tail: end("tailEnd"),
  };
}

function visibleLine(line: LineStyle | null | undefined): LineStyle | null {
  return line && line.color ? line : null;
}

/* ------------------------------------------------------------ Text styles */

type ParaProps = Partial<{
  align: Paragraph["align"];
  marL: number;
  indent: number;
  spaceBefore: Spacing;
  spaceAfter: Spacing;
  lineSpacing: Spacing;
  bullet: Bullet | null | "inherit-char";
  bulletChar: string;
  bulletFont: string | null;
  bulletColor: string | null;
  bulletSizePct: number;
  bulletNumber: { scheme: string; startAt: number };
}>;

type RunProps = Partial<Omit<Run, "text" | "br">>;

type LevelStyle = { para: ParaProps; run: RunProps };

const ALIGN: Record<string, Paragraph["align"]> = {
  l: "left",
  ctr: "center",
  r: "right",
  just: "justify",
  dist: "justify",
};

function readSpacing(element: Element | null): Spacing | undefined {
  if (!element) return undefined;
  const pct = kid(element, "spcPct");
  if (pct) return { pct: num(pct, "val", 100000) / 100000 };
  const pts = kid(element, "spcPts");
  if (pts) return { pts: num(pts, "val", 0) / 100 };
  return undefined;
}

function readRunProps(rPr: Element | null, scope: Scope, theme: Theme): RunProps {
  if (!rPr) return {};
  const props: RunProps = {};
  const size = attr(rPr, "sz");
  if (size !== null) props.size = Number(size);
  const bold = attr(rPr, "b");
  if (bold !== null) props.bold = bold === "1" || bold === "true";
  const italic = attr(rPr, "i");
  if (italic !== null) props.italic = italic === "1" || italic === "true";
  const underline = attr(rPr, "u");
  if (underline !== null) props.underline = underline !== "none";
  const strike = attr(rPr, "strike");
  if (strike !== null) props.strike = strike !== "noStrike";
  const baseline = attr(rPr, "baseline");
  if (baseline !== null) props.baseline = Number(baseline) / 1000;
  const cap = attr(rPr, "cap");
  if (cap !== null) props.caps = cap === "all";
  const spacing = attr(rPr, "spc");
  if (spacing !== null) props.spacing = Number(spacing);
  const fill = readPaint(rPr, scope);
  if (fill && fill.kind === "solid") props.color = fill.color;
  else if (fill && fill.kind === "gradient") props.color = fill.stops[0].color;
  const highlight = readColor(kid(rPr, "highlight"), scope.color);
  if (highlight) props.highlight = highlight;
  const latin = attr(kid(rPr, "latin"), "typeface") ?? attr(kid(rPr, "ea"), "typeface");
  if (latin) props.font = resolveFont(latin, theme);
  return props;
}

function resolveFont(typeface: string, theme: Theme) {
  if (typeface.startsWith("+mj")) return theme.majorFont;
  if (typeface.startsWith("+mn")) return theme.minorFont;
  return typeface;
}

function readLevel(pPr: Element | null, scope: Scope, theme: Theme): LevelStyle {
  const para: ParaProps = {};
  if (!pPr) return { para, run: {} };
  const align = attr(pPr, "algn");
  if (align && ALIGN[align]) para.align = ALIGN[align];
  const marL = attr(pPr, "marL");
  if (marL !== null) para.marL = Number(marL);
  const indent = attr(pPr, "indent");
  if (indent !== null) para.indent = Number(indent);
  const before = readSpacing(kid(pPr, "spcBef"));
  if (before) para.spaceBefore = before;
  const after = readSpacing(kid(pPr, "spcAft"));
  if (after) para.spaceAfter = after;
  const line = readSpacing(kid(pPr, "lnSpc"));
  if (line) para.lineSpacing = line;
  if (kid(pPr, "buNone")) para.bullet = null;
  const buChar = kid(pPr, "buChar");
  if (buChar) {
    para.bullet = "inherit-char";
    para.bulletChar = attr(buChar, "char") ?? "•";
  }
  const buAuto = kid(pPr, "buAutoNum");
  if (buAuto) {
    para.bullet = "inherit-char";
    para.bulletNumber = { scheme: attr(buAuto, "type") ?? "arabicPeriod", startAt: num(buAuto, "startAt", 1) };
  }
  const buFont = kid(pPr, "buFont");
  if (buFont) para.bulletFont = attr(buFont, "typeface");
  const buColor = kid(pPr, "buClr");
  if (buColor) para.bulletColor = readColor(buColor, scope.color);
  const buSize = kid(pPr, "buSzPct");
  if (buSize) para.bulletSizePct = num(buSize, "val", 100000) / 1000;
  return { para, run: readRunProps(kid(pPr, "defRPr"), scope, theme) };
}

/** A list style (lstStyle, titleStyle …) as nine levels. */
function readListStyle(element: Element | null, scope: Scope, theme: Theme): LevelStyle[] {
  const levels: LevelStyle[] = [];
  for (let level = 1; level <= 9; level += 1) {
    levels.push(readLevel(kid(element, `lvl${level}pPr`), scope, theme));
  }
  return levels;
}

function mergeLevels(stack: LevelStyle[][], level: number): LevelStyle {
  const merged: LevelStyle = { para: {}, run: {} };
  for (const styles of stack) {
    const style = styles[level];
    if (!style) continue;
    Object.assign(merged.para, style.para);
    Object.assign(merged.run, style.run);
  }
  return merged;
}

/* ------------------------------------------------------------- Context */

type Placeholder = { type: string; idx: string | null };

type LayoutInfo = {
  part: Part;
  showMasterShapes: boolean;
  placeholders: { ph: Placeholder; shape: Element }[];
};

type MasterInfo = {
  part: Part;
  color: ColorContext;
  titleStyle: LevelStyle[];
  bodyStyle: LevelStyle[];
  otherStyle: LevelStyle[];
  placeholders: { ph: Placeholder; shape: Element }[];
};

type DeckContext = {
  reader: PackageReader;
  theme: Theme;
  defaultStyle: LevelStyle[];
  slideWidth: number;
  slideHeight: number;
};

function readPlaceholder(shape: Element): Placeholder | null {
  const nvPr = kids(shape).find((child) => child.localName.startsWith("nv"));
  const ph = path(nvPr ?? null, "nvPr", "ph");
  if (!ph) return null;
  return { type: attr(ph, "type") ?? "body", idx: attr(ph, "idx") };
}

function placeholderShapes(spTree: Element | null) {
  const found: { ph: Placeholder; shape: Element }[] = [];
  for (const shape of kids(spTree)) {
    const ph = readPlaceholder(shape);
    if (ph) found.push({ ph, shape });
  }
  return found;
}

const titleTypes = new Set(["title", "ctrTitle"]);
const bodyTypes = new Set(["body", "subTitle", "obj"]);

function sameKind(left: string, right: string) {
  if (left === right) return true;
  if (titleTypes.has(left) && titleTypes.has(right)) return true;
  if (bodyTypes.has(left) && bodyTypes.has(right)) return true;
  return false;
}

function findLayoutPlaceholder(layout: LayoutInfo | null, ph: Placeholder) {
  if (!layout) return null;
  if (ph.idx !== null) {
    const byIdx = layout.placeholders.find((item) => item.ph.idx === ph.idx);
    if (byIdx) return byIdx.shape;
  }
  return layout.placeholders.find((item) => item.ph.type === ph.type)?.shape ?? null;
}

function findMasterPlaceholder(master: MasterInfo | null, ph: Placeholder) {
  if (!master) return null;
  return (
    master.placeholders.find((item) => item.ph.type === ph.type)?.shape ??
    master.placeholders.find((item) => sameKind(item.ph.type, ph.type))?.shape ??
    null
  );
}

/* --------------------------------------------------------------- Shapes */

type ShapeScope = Scope & {
  deck: DeckContext;
  master: MasterInfo | null;
  layout: LayoutInfo | null;
  keyPrefix: string;
  /** On a layout or master, placeholders are prompts: skip them. */
  skipPlaceholders: boolean;
};

function readTransform(xfrm: Element | null): (Box & { rotation: number; flipH: boolean; flipV: boolean }) | null {
  if (!xfrm) return null;
  const off = kid(xfrm, "off");
  const ext = kid(xfrm, "ext");
  if (!off || !ext) return null;
  return {
    x: num(off, "x", 0),
    y: num(off, "y", 0),
    w: num(ext, "cx", 0),
    h: num(ext, "cy", 0),
    rotation: num(xfrm, "rot", 0) / 60000,
    flipH: attr(xfrm, "flipH") === "1",
    flipV: attr(xfrm, "flipV") === "1",
  };
}

type GroupMap = (box: Box) => Box;
const identity: GroupMap = (box) => box;

function readShapeTree(tree: Element | null, scope: ShapeScope, map: GroupMap): SlideElement[] {
  const elements: SlideElement[] = [];
  for (const child of kids(tree)) {
    let node: Element | null = child;
    if (child.localName === "AlternateContent") {
      // The fallback is what older readers use: usually a plain picture of
      // an equation, an icon or a video poster. It renders far more reliably.
      const fallback = kid(child, "Fallback");
      const choice = kid(child, "Choice");
      node = (fallback && kids(fallback)[0]) ?? (choice && kids(choice)[0]) ?? null;
      if (!node) continue;
    }
    const element = readElement(node, scope, map);
    if (element) elements.push(element);
  }
  return elements;
}

function readElement(node: Element, scope: ShapeScope, map: GroupMap): SlideElement | null {
  const name = node.localName;
  if (!["sp", "pic", "grpSp", "graphicFrame", "cxnSp"].includes(name)) return null;
  const nv = kids(node).find((child) => child.localName.startsWith("nv"));
  const cNvPr = kid(nv, "cNvPr");
  if (attr(cNvPr, "hidden") === "1") return null;
  const ph = readPlaceholder(node);
  if (ph && scope.skipPlaceholders) return null;
  const id = attr(cNvPr, "id") ?? Math.random().toString(36).slice(2);
  const key = `${scope.keyPrefix}${id}`;
  const label = attr(cNvPr, "name") ?? "";

  // Placeholders take position, fill and text styles from the layout and master.
  const layoutShape = ph ? findLayoutPlaceholder(scope.layout, ph) : null;
  const masterShape = ph ? findMasterPlaceholder(scope.master, ph) : null;
  const spPrOf = (shape: Element | null) => (shape ? kid(shape, "spPr") ?? kid(shape, "grpSpPr") : null);
  const spPr = spPrOf(node);

  const transform =
    name === "graphicFrame"
      ? readTransform(kid(node, "xfrm"))
      : readTransform(kid(spPr, "xfrm")) ??
        readTransform(kid(spPrOf(layoutShape), "xfrm")) ??
        readTransform(kid(spPrOf(masterShape), "xfrm"));
  if (!transform) return null;
  const box = map(transform);
  const base: SlideElement = {
    key,
    kind: "shape",
    name: label,
    box,
    rotation: transform.rotation,
    flipH: transform.flipH,
    flipV: transform.flipV,
    geometry: null,
    fill: null,
    line: null,
    text: null,
    image: null,
    children: [],
    table: null,
  };

  if (name === "grpSp") {
    const groupPr = kid(node, "grpSpPr");
    const xfrm = kid(groupPr, "xfrm");
    const childOff = kid(xfrm, "chOff");
    const childExt = kid(xfrm, "chExt");
    const chX = num(childOff, "x", transform.x);
    const chY = num(childOff, "y", transform.y);
    const chW = num(childExt, "cx", transform.w) || 1;
    const chH = num(childExt, "cy", transform.h) || 1;
    const scaleX = transform.w / chW;
    const scaleY = transform.h / chH;
    // Children are placed in the group's own coordinates; map them through
    // the group into slide coordinates (rotation is applied by nesting).
    const childMap: GroupMap = (child) =>
      map({
        x: transform.x + (child.x - chX) * scaleX,
        y: transform.y + (child.y - chY) * scaleY,
        w: child.w * scaleX,
        h: child.h * scaleY,
      });
    return { ...base, kind: "group", children: readShapeTree(node, scope, childMap) };
  }

  if (name === "graphicFrame") {
    const data = path(node, "graphic", "graphicData");
    const uri = attr(data, "uri") ?? "";
    const table = kid(data, "tbl");
    if (table) return { ...base, kind: "table", table: readTable(table, scope) };
    if (uri.includes("diagram")) {
      const children = readSmartArt(data, scope, box);
      return children.length > 0 ? { ...base, kind: "group", children } : null;
    }
    if (uri.includes("chart")) return { ...base, kind: "placeholder-chart" };
    return null;
  }

  if (name === "pic") {
    const blipFill = kid(node, "blipFill");
    const blip = kid(blipFill, "blip");
    // Prefer the SVG version of an icon when one is embedded.
    const svgBlip = descendants(blip, "svgBlip")[0] ?? null;
    const src = (svgBlip ? blipUrl(svgBlip, scope) : null) ?? blipUrl(blip, scope);
    if (!src) return null;
    const rect = kid(blipFill, "srcRect");
    const crop = rect
      ? {
          l: num(rect, "l", 0) / 100000,
          t: num(rect, "t", 0) / 100000,
          r: num(rect, "r", 0) / 100000,
          b: num(rect, "b", 0) / 100000,
        }
      : null;
    return {
      ...base,
      kind: "image",
      image: { src, crop },
      geometry: readGeometry(spPr),
      line: visibleLine(readLine(kid(spPr, "ln"), scope)),
    };
  }

  // sp and cxnSp: a shape with optional text.
  const style = kid(node, "style");
  const styleRef = (refName: string) => kid(style, refName);
  const refColor = (refName: string) => readHex(styleRef(refName), scope.color);
  const geometry =
    readGeometry(spPr) ?? readGeometry(spPrOf(layoutShape)) ?? readGeometry(spPrOf(masterShape)) ??
    (name === "cxnSp" ? { kind: "preset" as const, name: "line", adj: {} } : null);

  let fill = readPaint(spPr, scope);
  if (fill === undefined && ph) fill = readPaint(spPrOf(layoutShape), scope) ?? readPaint(spPrOf(masterShape), scope);
  if (fill === undefined && style) fill = themeFill(styleRef("fillRef"), scope, refColor("fillRef"));
  let line = readLine(kid(spPr, "ln"), scope);
  const lineRef = styleRef("lnRef");
  if (style && lineRef && num(lineRef, "idx", 0) > 0) {
    const themed = themeLine(lineRef, scope, refColor("lnRef"));
    if (line === undefined) line = themed;
    else if (line && themed && !line.color) line = { ...line, color: themed.color };
  }
  // An <a:ln> with no fill and no themed line style draws nothing in PowerPoint.
  if (line && !line.color) line = null;

  const fontRefColor = readColor(styleRef("fontRef"), scope.color);
  const text = readTextBody(kid(node, "txBody"), scope, {
    ph,
    layoutShape,
    masterShape,
    fontRefColor,
    isTextBox: attr(kid(nv, "cNvSpPr"), "txBox") === "1",
  });

  return {
    ...base,
    geometry,
    fill: fill ?? null,
    line: line ?? null,
    text,
  };
}

function themeFill(ref: Element | null, scope: ShapeScope, color: string | null): Paint | null {
  if (!ref) return null;
  const index = num(ref, "idx", 0);
  if (index <= 0) return null;
  const styles = index >= 1000 ? scope.deck.theme.backgroundFills : scope.deck.theme.fillStyles;
  const style = styles[(index >= 1000 ? index - 1000 : index) - 1];
  if (!style) return color ? { kind: "solid", color: `#${color}` } : null;
  const wrapper = style.ownerDocument.createElement("wrap");
  wrapper.appendChild(style.cloneNode(true));
  return readPaint(wrapper, scope, color) ?? null;
}

function themeLine(ref: Element, scope: ShapeScope, color: string | null): LineStyle | null {
  const index = num(ref, "idx", 0);
  const style = scope.deck.theme.lineStyles[index - 1];
  if (!style) return color ? { color: `#${color}`, width: 12700, dash: null, head: null, tail: null } : null;
  return readLine(style, scope, color) ?? null;
}

function readGeometry(spPr: Element | null): Geometry | null {
  const preset = kid(spPr, "prstGeom");
  if (preset) {
    const adj: Record<string, number> = {};
    for (const guide of kids(kid(preset, "avLst"), "gd")) {
      const match = (attr(guide, "fmla") ?? "").match(/val\s+(-?\d+)/);
      if (match) adj[attr(guide, "name") ?? ""] = Number(match[1]);
    }
    return { kind: "preset", name: attr(preset, "prst") ?? "rect", adj };
  }
  const custom = kid(spPr, "custGeom");
  if (!custom) return null;
  const paths: CustomPath[] = [];
  for (const shapePath of kids(kid(custom, "pathLst"), "path")) {
    const width = num(shapePath, "w", 0);
    const height = num(shapePath, "h", 0);
    const commands: [string, ...number[]][] = [];
    let current = { x: 0, y: 0 };
    const point = (pt: Element | null) => ({ x: num(pt, "x", 0), y: num(pt, "y", 0) });
    for (const command of kids(shapePath)) {
      const pts = kids(command, "pt").map(point);
      switch (command.localName) {
        case "moveTo":
        case "lnTo":
          if (pts[0]) {
            commands.push([command.localName === "moveTo" ? "M" : "L", pts[0].x, pts[0].y]);
            current = pts[0];
          }
          break;
        case "cubicBezTo":
          if (pts.length === 3) {
            commands.push(["C", ...pts.flatMap((pt) => [pt.x, pt.y])]);
            current = pts[2];
          }
          break;
        case "quadBezTo":
          if (pts.length === 2) {
            commands.push(["Q", ...pts.flatMap((pt) => [pt.x, pt.y])]);
            current = pts[1];
          }
          break;
        case "arcTo": {
          const wR = num(command, "wR", 0);
          const hR = num(command, "hR", 0);
          const start = (num(command, "stAng", 0) / 60000) * (Math.PI / 180);
          const sweep = (num(command, "swAng", 0) / 60000) * (Math.PI / 180);
          const centerX = current.x - wR * Math.cos(start);
          const centerY = current.y - hR * Math.sin(start);
          const end = { x: centerX + wR * Math.cos(start + sweep), y: centerY + hR * Math.sin(start + sweep) };
          commands.push(["A", wR, hR, 0, Math.abs(sweep) > Math.PI ? 1 : 0, sweep > 0 ? 1 : 0, end.x, end.y]);
          current = end;
          break;
        }
        case "close":
          commands.push(["Z"]);
          break;
      }
    }
    paths.push({
      w: width,
      h: height,
      commands,
      fill: attr(shapePath, "fill") !== "none",
      stroke: attr(shapePath, "stroke") !== "0",
    });
  }
  return paths.length > 0 ? { kind: "custom", paths } : null;
}

function readSmartArt(data: Element | null, scope: ShapeScope, frame: Box): SlideElement[] {
  // SmartArt keeps a pre-drawn copy of the diagram ("drawing" part) that
  // uses ordinary shapes. Its id is in the data part's extension list.
  const relIds = kid(data, "relIds");
  const dataRel = scope.part.rels.get(attr(relIds, "dm") ?? "");
  if (!dataRel) return [];
  const dataPart = scope.reader.part(dataRel.target);
  const drawingId = attr(descendants(dataPart?.xml.documentElement, "dataModelExt")[0] ?? null, "relId");
  const drawingRel = drawingId ? scope.part.rels.get(drawingId) : undefined;
  const drawing = drawingRel ? scope.reader.part(drawingRel.target) : null;
  if (!drawing) return [];
  const tree = descendants(drawing.xml.documentElement, "spTree")[0] ?? null;
  const inner: ShapeScope = {
    ...scope,
    part: drawing,
    keyPrefix: `${scope.keyPrefix}dgm${frame.x}-`,
    skipPlaceholders: true,
  };
  return readShapeTree(tree, inner, (box) => ({ ...box, x: frame.x + box.x, y: frame.y + box.y }));
}

function readTable(table: Element, scope: ShapeScope): TableModel {
  const tblPr = kid(table, "tblPr");
  const styled = Boolean(kid(tblPr, "tableStyleId"));
  const firstRow = attr(tblPr, "firstRow") === "1";
  const bandRow = attr(tblPr, "bandRow") === "1";
  const accent = scope.color.theme.colors.accent1 ?? "4472C4";
  const [ar, ag, ab] = hexToRgb(accent);
  const columns = kids(kid(table, "tblGrid"), "gridCol").map((col) => num(col, "w", 0));
  const rows = kids(table, "tr").map((row, rowIndex) => ({
    height: num(row, "h", 0),
    cells: kids(row, "tc").map((cell) => {
      const tcPr = kid(cell, "tcPr");
      let fill = readPaint(tcPr, scope);
      // An approximation of the default "Medium Style 2" table look.
      const header = styled && firstRow && rowIndex === 0;
      if (fill === undefined && styled) {
        fill = header
          ? { kind: "solid", color: `rgb(${ar}, ${ag}, ${ab})` }
          : {
              kind: "solid",
              color:
                bandRow && (rowIndex - (firstRow ? 1 : 0)) % 2 === 0
                  ? `rgb(${Math.round(255 - (255 - ar) * 0.4)}, ${Math.round(255 - (255 - ag) * 0.4)}, ${Math.round(255 - (255 - ab) * 0.4)})`
                  : `rgb(${Math.round(255 - (255 - ar) * 0.2)}, ${Math.round(255 - (255 - ag) * 0.2)}, ${Math.round(255 - (255 - ab) * 0.2)})`,
            };
      }
      const border = (name: string) => visibleLine(readLine(kid(tcPr, name), scope));
      const text = readTextBody(kid(cell, "txBody"), scope, {
        ph: null,
        layoutShape: null,
        masterShape: null,
        fontRefColor: header ? "rgb(255, 255, 255)" : null,
        isTextBox: true,
        insets: [num(tcPr, "marL", 91440), num(tcPr, "marT", 45720), num(tcPr, "marR", 91440), num(tcPr, "marB", 45720)],
        anchor: attr(tcPr, "anchor"),
        boldDefault: header,
      });
      return {
        text,
        fill: fill ?? null,
        colSpan: num(cell, "gridSpan", 1),
        rowSpan: num(cell, "rowSpan", 1),
        merged: attr(cell, "hMerge") === "1" || attr(cell, "vMerge") === "1",
        borders: {
          l: border("lnL"),
          r: border("lnR"),
          t: border("lnT"),
          b: border("lnB"),
        },
      };
    }),
  }));
  return { columns, rows };
}

/* ------------------------------------------------------------------ Text */

type TextSources = {
  ph: Placeholder | null;
  layoutShape: Element | null;
  masterShape: Element | null;
  fontRefColor: string | null;
  isTextBox: boolean;
  insets?: [number, number, number, number];
  anchor?: string | null;
  boldDefault?: boolean;
};

function readTextBody(txBody: Element | null, scope: ShapeScope, sources: TextSources): TextBody | null {
  if (!txBody) return null;
  const paragraphs = kids(txBody, "p");
  const hasText = paragraphs.some((p) => kids(p).some((child) => ["r", "fld"].includes(child.localName) && (kid(child, "t")?.textContent ?? "") !== ""));
  if (!hasText) return null;

  const theme = scope.deck.theme;
  const { ph } = sources;
  const master = scope.master;
  const baseStyle = !ph
    ? scope.deck.defaultStyle
    : titleTypes.has(ph.type)
      ? master?.titleStyle ?? []
      : bodyTypes.has(ph.type)
        ? master?.bodyStyle ?? []
        : master?.otherStyle ?? [];
  const listStyleOf = (shape: Element | null) =>
    shape ? readListStyle(path(shape, "txBody", "lstStyle"), scope, theme) : [];
  const stack: LevelStyle[][] = [
    baseStyle,
    listStyleOf(sources.masterShape),
    listStyleOf(sources.layoutShape),
    readListStyle(kid(txBody, "lstStyle"), scope, theme),
  ];

  // Body properties: master → layout → shape.
  const bodies = [
    path(sources.masterShape, "txBody", "bodyPr"),
    path(sources.layoutShape, "txBody", "bodyPr"),
    kid(txBody, "bodyPr"),
  ];
  let insets: [number, number, number, number] = sources.insets ?? [91440, 45720, 91440, 45720];
  let anchor: TextBody["anchor"] = (sources.anchor as TextBody["anchor"]) ?? "t";
  let wrap = true;
  let fontScale = 1;
  let lineReduction = 0;
  let vertical = false;
  for (const body of bodies) {
    if (!body) continue;
    insets = [
      num(body, "lIns", insets[0]),
      num(body, "tIns", insets[1]),
      num(body, "rIns", insets[2]),
      num(body, "bIns", insets[3]),
    ];
    const anchorValue = attr(body, "anchor");
    if (anchorValue === "t" || anchorValue === "ctr" || anchorValue === "b") anchor = anchorValue;
    if (attr(body, "wrap") === "none") wrap = false;
    else if (attr(body, "wrap") === "square") wrap = true;
    const autofit = kid(body, "normAutofit");
    if (autofit) {
      fontScale = num(autofit, "fontScale", 100000) / 100000;
      lineReduction = num(autofit, "lnSpcReduction", 0) / 100000;
    }
    const vert = attr(body, "vert");
    if (vert) vertical = vert === "vert" || vert === "vert270" || vert === "eaVert";
  }

  const textHex = theme.colors[scope.color.map.tx1 ?? "dk1"] ?? theme.colors.dk1 ?? "000000";
  const defaultColor = sources.fontRefColor ?? `#${textHex}`;
  const counters = new Map<number, { scheme: string; value: number }>();
  const result: Paragraph[] = paragraphs.map((paragraph, index) => {
    const pPr = kid(paragraph, "pPr");
    const level = Math.min(8, num(pPr, "lvl", 0));
    const own = readLevel(pPr, scope, theme);
    const merged = mergeLevels(stack, level);
    const para = { ...merged.para, ...own.para };
    const baseRun: RunProps = { ...merged.run, ...own.run };

    const runs: Run[] = [];
    for (const child of kids(paragraph)) {
      if (child.localName === "br") {
        runs.push(makeRun("", baseRun, readRunProps(kid(child, "rPr"), scope, theme), sources, defaultColor, true));
      } else if (child.localName === "r" || child.localName === "fld") {
        let text = kid(child, "t")?.textContent ?? "";
        if (child.localName === "fld" && attr(child, "type") === "slidenum") text = String(scope.slideNumber);
        runs.push(makeRun(text, baseRun, readRunProps(kid(child, "rPr"), scope, theme), sources, defaultColor));
      }
    }
    const endProps = readRunProps(kid(paragraph, "endParaRPr"), scope, theme);
    const endSize = endProps.size ?? baseRun.size ?? 1800;

    const hasText = runs.some((run) => run.text.length > 0);
    let bullet: Bullet | null = null;
    if (hasText && para.bullet === "inherit-char") {
      const firstRun = runs.find((run) => run.text.length > 0);
      const bulletColor = para.bulletColor ?? firstRun?.color ?? null;
      const sizePct = para.bulletSizePct ?? 100;
      if (para.bulletNumber) {
        const counter = counters.get(level);
        const value =
          counter && counter.scheme === para.bulletNumber.scheme ? counter.value + 1 : para.bulletNumber.startAt;
        counters.set(level, { scheme: para.bulletNumber.scheme, value });
        bullet = { kind: "number", scheme: para.bulletNumber.scheme, startAt: value, color: bulletColor, sizePct };
      } else {
        bullet = {
          kind: "char",
          char: bulletCharacter(para.bulletChar ?? "•", para.bulletFont ?? null),
          color: bulletColor,
          sizePct,
          font: para.bulletFont && !/wingdings|symbol/i.test(para.bulletFont) ? para.bulletFont : null,
        };
      }
    }
    if (!para.bulletNumber || !hasText) {
      // A paragraph without numbering ends a numbered list at its level.
      if (hasText) counters.delete(level);
    }
    return {
      index,
      align: para.align ?? "left",
      level,
      marL: para.marL ?? 0,
      indent: para.indent ?? 0,
      spaceBefore: para.spaceBefore ?? {},
      spaceAfter: para.spaceAfter ?? {},
      lineSpacing: para.lineSpacing ?? null,
      bullet,
      runs,
      endSize,
    };
  });

  return { insets, anchor, wrap, fontScale, lineReduction, vertical, paragraphs: result };
}

/** Symbol and Wingdings text uses private code points; map the common ones. */
const SYMBOL_MAP: Record<number, string> = {
  0x22: "∀", 0x24: "∃", 0x27: "∋", 0x2a: "∗", 0x2d: "−", 0x40: "≅",
  0x41: "Α", 0x42: "Β", 0x43: "Χ", 0x44: "Δ", 0x45: "Ε", 0x46: "Φ", 0x47: "Γ", 0x48: "Η", 0x49: "Ι",
  0x4b: "Κ", 0x4c: "Λ", 0x4d: "Μ", 0x4e: "Ν", 0x4f: "Ο", 0x50: "Π", 0x51: "Θ", 0x52: "Ρ", 0x53: "Σ",
  0x54: "Τ", 0x55: "Υ", 0x57: "Ω", 0x58: "Ξ", 0x59: "Ψ", 0x5a: "Ζ", 0x5e: "⊥",
  0x61: "α", 0x62: "β", 0x63: "χ", 0x64: "δ", 0x65: "ε", 0x66: "φ", 0x67: "γ", 0x68: "η", 0x69: "ι",
  0x6a: "ϕ", 0x6b: "κ", 0x6c: "λ", 0x6d: "μ", 0x6e: "ν", 0x6f: "ο", 0x70: "π", 0x71: "θ", 0x72: "ρ",
  0x73: "σ", 0x74: "τ", 0x75: "υ", 0x76: "ϖ", 0x77: "ω", 0x78: "ξ", 0x79: "ψ", 0x7a: "ζ",
  0xa3: "≤", 0xa5: "∞", 0xab: "↔", 0xac: "←", 0xad: "↑", 0xae: "→", 0xaf: "↓", 0xb0: "°", 0xb1: "±",
  0xb3: "≥", 0xb4: "×", 0xb5: "∝", 0xb6: "∂", 0xb7: "•", 0xb8: "÷", 0xb9: "≠", 0xba: "≡", 0xbb: "≈",
  0xbc: "…", 0xc5: "⊕", 0xc6: "∅", 0xc7: "∩", 0xc8: "∪", 0xd6: "√", 0xd7: "⋅", 0xdb: "⇔", 0xdc: "⇐",
  0xdd: "⇑", 0xde: "⇒", 0xdf: "⇓", 0xe5: "∑", 0xf2: "∫",
};
const WINGDINGS_MAP: Record<number, string> = {
  0xe0: "➔", 0xe8: "➜", 0xd8: "➢", 0xfc: "✓", 0xfb: "✗", 0xfd: "☒", 0xfe: "☑", 0x6c: "●", 0x6e: "■",
  0x71: "❑", 0x76: "❖", 0xa7: "▪", 0x9f: "•", 0xf0: "⇨", 0x4a: "☺", 0x4c: "☹", 0xb2: "⧫", 0x77: "◆",
  0xe7: "←", 0xe9: "↑", 0xea: "↓", 0xdf: "⇦", 0xf3: "⇔",
};

function mapSymbolText(text: string, font: string | null) {
  const isSymbol = font ? /^symbol$/i.test(font) : false;
  const isWingdings = font ? /wingdings/i.test(font) : false;
  if (!isSymbol && !isWingdings && !/[\uF020-\uF0FF]/.test(text)) return text;
  const table = isWingdings ? WINGDINGS_MAP : SYMBOL_MAP;
  return Array.from(text)
    .map((char) => {
      const code = char.codePointAt(0) ?? 0;
      const base = code >= 0xf020 && code <= 0xf0ff ? code - 0xf000 : code;
      if (!isSymbol && !isWingdings && base === code) return char;
      return table[base] ?? SYMBOL_MAP[base] ?? (base === code ? char : "•");
    })
    .join("");
}

function makeRun(
  text: string,
  base: RunProps,
  own: RunProps,
  sources: TextSources,
  defaultColor: string | null,
  br = false,
): Run {
  const props = { ...base, ...own };
  const symbolFont = props.font && /^symbol$|wingdings/i.test(props.font);
  return {
    text: mapSymbolText(text, props.font ?? null),
    br: br || undefined,
    size: props.size ?? 1800,
    bold: props.bold ?? Boolean(sources.boldDefault),
    italic: props.italic ?? false,
    underline: props.underline ?? false,
    strike: props.strike ?? false,
    color: props.color ?? sources.fontRefColor ?? defaultColor,
    font: symbolFont ? null : props.font ?? null,
    baseline: props.baseline ?? 0,
    caps: props.caps ?? false,
    spacing: props.spacing ?? 0,
    highlight: props.highlight ?? null,
  };
}

/** Wingdings and Symbol bullets use private code points; show their look-alikes. */
function bulletCharacter(char: string, font: string | null) {
  if (!font || !/wingdings|symbol/i.test(font)) return char;
  const map: Record<string, string> = {
    "§": "▪",
    "Ø": "➢",
    "ü": "✓",
    "q": "❑",
    "v": "❖",
    "n": "■",
    "l": "●",
    "Ÿ": "•",
    "à": "➔",
    "è": "➜",
    "ð": "⇨",
    "o": "□",
    "w": "◆",
    "u": "◆",
    "·": "•",
    "-": "–",
    "": "▪",
    "": "➢",
    "": "✓",
    "": "•",
    "": "■",
    "": "●",
  };
  return map[char] ?? "•";
}

/* ------------------------------------------------------------ Animation */

function readAnimations(slideXml: Document): { steps: AnimationStep[]; initiallyHidden: string[] } {
  const timing = descendants(slideXml.documentElement, "timing")[0];
  const mainSequence = descendants(timing ?? null, "cTn").find((node) => attr(node, "nodeType") === "mainSeq");
  const steps: AnimationStep[] = [[]];
  if (!mainSequence) return { steps, initiallyHidden: [] };

  const delayOf = (cTn: Element | null) => {
    const cond = kids(kid(cTn, "stCondLst"), "cond")[0];
    const value = Number(attr(cond ?? null, "delay"));
    return Number.isFinite(value) ? value : 0;
  };

  const collect = (cTn: Element, offset: number, effects: (AnimationEffect & { nodeType: string })[]) => {
    const start = offset + delayOf(cTn);
    const presetClass = attr(cTn, "presetClass");
    if (presetClass) {
      // An effect: its targets, and how long its behaviours run.
      let duration = 0;
      for (const behaviour of descendants(cTn, "cTn")) {
        const dur = Number(attr(behaviour, "dur"));
        if (Number.isFinite(dur)) duration = Math.max(duration, delayOf(behaviour) + dur);
      }
      const targets = new Set<string>();
      for (const target of descendants(cTn, "spTgt")) {
        const id = attr(target, "spid");
        if (!id) continue;
        const range = descendants(target, "pRg")[0];
        if (range) {
          const first = num(range, "st", 0);
          const last = num(range, "end", first);
          for (let index = first; index <= last; index += 1) targets.add(`${id}#${index}`);
        } else {
          targets.add(id);
        }
      }
      const cls = ["entr", "exit", "emph", "path"].includes(presetClass)
        ? (presetClass as AnimationEffect["presetClass"])
        : "other";
      for (const target of targets) {
        effects.push({
          target,
          presetClass: cls,
          presetId: num(cTn, "presetID", 0),
          subtype: num(cTn, "presetSubtype", 0),
          start,
          duration: Math.min(duration, 5000),
          nodeType: attr(cTn, "nodeType") ?? "",
        });
      }
      return;
    }
    for (const child of kids(kid(cTn, "childTnLst"))) {
      const childTn = kid(child, "cTn");
      if (childTn) collect(childTn, start, effects);
    }
  };

  for (const group of kids(kid(mainSequence, "childTnLst"), "par")) {
    const groupTn = kid(group, "cTn");
    if (!groupTn) continue;
    const effects: (AnimationEffect & { nodeType: string })[] = [];
    // The group's own delay is "indefinite" (wait for a click); start at 0.
    for (const child of kids(kid(groupTn, "childTnLst"))) {
      const childTn = kid(child, "cTn");
      if (childTn) collect(childTn, 0, effects);
    }
    if (effects.length === 0) continue;
    const automatic = effects[0].nodeType === "withEffect" || effects[0].nodeType === "afterEffect";
    const clean: AnimationEffect[] = effects.map((effect) => ({
      target: effect.target,
      presetClass: effect.presetClass,
      presetId: effect.presetId,
      subtype: effect.subtype,
      start: effect.start,
      duration: effect.duration,
    }));
    if (automatic) {
      // Runs straight after the previous step (or as the slide appears).
      const previous = steps[steps.length - 1];
      const after = previous.reduce((end, effect) => Math.max(end, effect.start + effect.duration), 0);
      previous.push(...clean.map((effect) => ({ ...effect, start: effect.start + after })));
    } else {
      steps.push(clean);
    }
  }

  const firstClass = new Map<string, AnimationEffect["presetClass"]>();
  for (const step of steps) {
    for (const effect of step) {
      if (!firstClass.has(effect.target)) firstClass.set(effect.target, effect.presetClass);
    }
  }
  const initiallyHidden = [...firstClass.entries()]
    .filter(([, cls]) => cls === "entr")
    .map(([target]) => target);
  return { steps, initiallyHidden };
}

/* ------------------------------------------------------------------ Deck */

function readTheme(part: Part | null): Theme {
  const root = part?.xml.documentElement ?? null;
  const colors: Record<string, string> = {};
  const scheme = descendants(root, "clrScheme")[0] ?? null;
  for (const entry of kids(scheme)) {
    const value = kids(entry)[0];
    if (!value) continue;
    colors[entry.localName] =
      value.localName === "sysClr" ? attr(value, "lastClr") ?? "000000" : attr(value, "val") ?? "000000";
  }
  const fontScheme = descendants(root, "fontScheme")[0] ?? null;
  const latin = (name: string) => attr(path(fontScheme, name, "latin"), "typeface") ?? "Calibri";
  const format = descendants(root, "fmtScheme")[0] ?? null;
  return {
    colors,
    majorFont: latin("majorFont"),
    minorFont: latin("minorFont"),
    fillStyles: kids(kid(format, "fillStyleLst")),
    lineStyles: kids(kid(format, "lnStyleLst")),
    backgroundFills: kids(kid(format, "bgFillStyleLst")),
  };
}

function readColorMap(element: Element | null): Record<string, string> {
  const map: Record<string, string> = {
    bg1: "lt1",
    tx1: "dk1",
    bg2: "lt2",
    tx2: "dk2",
  };
  if (!element) return map;
  for (const attribute of Array.from(element.attributes)) map[attribute.localName] = attribute.value;
  return map;
}

function readBackground(cSld: Element | null, scope: ShapeScope): Paint | null | undefined {
  const background = kid(cSld, "bg");
  if (!background) return undefined;
  const properties = kid(background, "bgPr");
  if (properties) return readPaint(properties, scope) ?? null;
  const reference = kid(background, "bgRef");
  if (reference) return themeFill(reference, scope, readHex(reference, scope.color));
  return undefined;
}

export function isPowerPointFile(name: string) {
  return /\.pptx$/i.test(name);
}

export async function readPowerPoint(file: Blob): Promise<Deck> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  // Skip audio and video: they can be very large and are not shown.
  const files = unzipSync(bytes, {
    filter: (entry) => !/\.(mp4|m4v|mov|wmv|avi|mpg|mpeg|mp3|wav|m4a|wma|aac)$/i.test(entry.name),
  });
  const reader = new PackageReader(files);
  const presentation = reader.part("ppt/presentation.xml");
  if (!presentation) throw new Error("This does not look like a PowerPoint file.");
  const root = presentation.xml.documentElement;
  const size = kid(root, "sldSz");
  const slideWidth = num(size, "cx", 12192000);
  const slideHeight = num(size, "cy", 6858000);

  const themeRel = [...presentation.rels.values()].find((rel) => rel.type.endsWith("/theme"));
  const presentationTheme = readTheme(themeRel ? reader.part(themeRel.target) : null);
  const baseScope = (part: Part, color: ColorContext, deck: DeckContext): ShapeScope => ({
    reader,
    part,
    color,
    slideNumber: 0,
    deck,
    master: null,
    layout: null,
    keyPrefix: "",
    skipPlaceholders: false,
  });
  const presentationDeck: DeckContext = {
    reader,
    theme: presentationTheme,
    defaultStyle: [],
    slideWidth,
    slideHeight,
  };
  presentationDeck.defaultStyle = readListStyle(
    kid(root, "defaultTextStyle"),
    baseScope(presentation, { theme: presentationTheme, map: readColorMap(null) }, presentationDeck),
    presentationTheme,
  );

  const masters = new Map<string, { info: MasterInfo; deck: DeckContext }>();
  const masterFor = (masterPath: string) => {
    const cached = masters.get(masterPath);
    if (cached) return cached;
    const part = reader.part(masterPath);
    if (!part) return null;
    const themePath = [...part.rels.values()].find((rel) => rel.type.endsWith("/theme"))?.target;
    const theme = themePath ? readTheme(reader.part(themePath)) : presentationTheme;
    const deck: DeckContext = { ...presentationDeck, theme };
    const color: ColorContext = { theme, map: readColorMap(kid(part.xml.documentElement, "clrMap")) };
    const scope = baseScope(part, color, deck);
    const txStyles = kid(part.xml.documentElement, "txStyles");
    const info: MasterInfo = {
      part,
      color,
      titleStyle: readListStyle(kid(txStyles, "titleStyle"), scope, theme),
      bodyStyle: readListStyle(kid(txStyles, "bodyStyle"), scope, theme),
      otherStyle: readListStyle(kid(txStyles, "otherStyle"), scope, theme),
      placeholders: placeholderShapes(path(part.xml.documentElement, "cSld", "spTree")),
    };
    const entry = { info, deck };
    masters.set(masterPath, entry);
    return entry;
  };

  const slideIds = kids(kid(root, "sldIdLst"), "sldId");
  const slides: SlideModel[] = [];
  for (const slideId of slideIds) {
    // sldId has both an "id" and an "r:id"; the relationship is the prefixed one.
    const relationId = Array.from(slideId.attributes).find((item) => item.name.includes(":") && item.localName === "id")?.value;
    const rel = presentation.rels.get(relationId ?? "");
    if (!rel) continue;
    const slidePart = reader.part(rel.target);
    if (!slidePart) continue;
    const slideRoot = slidePart.xml.documentElement;
    if (attr(slideRoot, "show") === "0") continue; // hidden slide

    const layoutPath = [...slidePart.rels.values()].find((item) => item.type.endsWith("/slideLayout"))?.target;
    const layoutPart = layoutPath ? reader.part(layoutPath) : null;
    const masterPath = layoutPart
      ? [...layoutPart.rels.values()].find((item) => item.type.endsWith("/slideMaster"))?.target
      : undefined;
    const master = masterPath ? masterFor(masterPath) : null;
    const deck = master?.deck ?? presentationDeck;
    const color = master?.info.color ?? { theme: presentationTheme, map: readColorMap(null) };
    const layout: LayoutInfo | null = layoutPart
      ? {
          part: layoutPart,
          showMasterShapes: attr(layoutPart.xml.documentElement, "showMasterSp") !== "0",
          placeholders: placeholderShapes(path(layoutPart.xml.documentElement, "cSld", "spTree")),
        }
      : null;
    const number = slides.length + 1;
    const scopeFor = (part: Part, keyPrefix: string, skipPlaceholders: boolean): ShapeScope => ({
      reader,
      part,
      color,
      slideNumber: number,
      deck,
      master: master?.info ?? null,
      layout,
      keyPrefix,
      skipPlaceholders,
    });

    const slideScope = scopeFor(slidePart, "", false);
    const layoutScope = layoutPart ? scopeFor(layoutPart, "layout-", true) : null;
    const masterScope = master ? scopeFor(master.info.part, "master-", true) : null;

    const showMaster = attr(slideRoot, "showMasterSp") !== "0";
    const elements: SlideElement[] = [];
    if (showMaster && (layout?.showMasterShapes ?? true) && masterScope && master) {
      elements.push(...readShapeTree(path(master.info.part.xml.documentElement, "cSld", "spTree"), masterScope, identity));
    }
    if (showMaster && layoutScope && layoutPart) {
      elements.push(...readShapeTree(path(layoutPart.xml.documentElement, "cSld", "spTree"), layoutScope, identity));
    }
    elements.push(...readShapeTree(path(slideRoot, "cSld", "spTree"), slideScope, identity));

    const background =
      readBackground(kid(slideRoot, "cSld"), slideScope) ??
      (layoutPart && layoutScope ? readBackground(kid(layoutPart.xml.documentElement, "cSld"), layoutScope) : undefined) ??
      (master && masterScope ? readBackground(kid(master.info.part.xml.documentElement, "cSld"), masterScope) : undefined) ??
      { kind: "solid" as const, color: "rgb(255, 255, 255)" };

    const animation = readAnimations(slidePart.xml);
    slides.push({ number, background, elements, ...animation });
  }

  if (slides.length === 0) throw new Error("This presentation has no slides to show.");
  return { width: slideWidth, height: slideHeight, slides, urls: reader.urls };
}

export function closeDeck(deck: Deck) {
  for (const url of deck.urls) URL.revokeObjectURL(url);
}

/** CSS for a paint used as a background. */
export function paintCss(paint: Paint | null): string | undefined {
  if (!paint) return undefined;
  if (paint.kind === "solid") return paint.color;
  if (paint.kind === "image") return `url("${paint.src}") center / 100% 100% no-repeat`;
  const list = paint.stops.map((stop) => `${stop.color} ${stop.pos}%`).join(", ");
  return paint.radial ? `radial-gradient(circle, ${list})` : `linear-gradient(${paint.angle + 90}deg, ${list})`;
}
