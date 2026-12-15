"use client";

/*
 * Draws one PowerPoint slide from the model in pptx.ts, and plays its
 * animations one click ("step") at a time.
 *
 * Everything is sized in container units of the slide's width (cqw), so a
 * slide looks the same at any size, from a thumbnail to a zoomed-in board.
 */
import { memo, useState, type CSSProperties, type ReactNode } from "react";
import {
  EMU_PER_PT,
  paintCss,
  type AnimationEffect,
  type Deck,
  type LineStyle,
  type Paint,
  type Paragraph,
  type Run,
  type SlideElement,
  type SlideModel,
  type TableModel,
  type TextBody,
} from "./pptx";

type Units = { u: (emu: number) => string; pt: (hundredths: number) => string };

const FONT_FALLBACK = `Calibri, Carlito, "Helvetica Neue", Arial, sans-serif`;

/** Free, metric-compatible stand-ins for the Office fonts (Calibri, Cambria). */
export const OFFICE_FONTS_CSS =
  "https://fonts.googleapis.com/css2?family=Caladea:ital,wght@0,400;0,700;1,400;1,700&family=Carlito:ital,wght@0,400;0,700;1,400;1,700&display=swap";

function fontStack(font: string) {
  if (/calibri/i.test(font)) return `"${font}", Carlito, ${FONT_FALLBACK}`;
  if (/cambria/i.test(font)) return `"${font}", Caladea, Georgia, serif`;
  if (/times|georgia|garamond|book antiqua|palatino/i.test(font)) return `"${font}", Georgia, "Times New Roman", serif`;
  if (/courier|consolas|mono/i.test(font)) return `"${font}", Menlo, Consolas, monospace`;
  return `"${font}", ${FONT_FALLBACK}`;
}

/** Targets hidden at a given step, and the effects that animate into it. */
export function slideStateAt(slide: SlideModel, step: number) {
  const hidden = new Set(slide.initiallyHidden);
  const last = Math.min(step, slide.steps.length - 1);
  for (let index = 0; index <= last; index += 1) {
    for (const effect of slide.steps[index]) {
      if (effect.presetClass === "entr") hidden.delete(effect.target);
      else if (effect.presetClass === "exit") hidden.add(effect.target);
    }
  }
  return hidden;
}

/** How many clicks a slide's animations take. */
export function slideClicks(slide: SlideModel) {
  return Math.max(0, slide.steps.length - 1);
}

export const SlideView = memo(function SlideView({
  deck,
  slide,
  step,
  animate = true,
}: {
  deck: Deck;
  slide: SlideModel;
  /** Clicks done so far; Infinity shows the finished slide. */
  step: number;
  animate?: boolean;
}) {
  // Remember the step we came from, to know whether to animate into this one:
  // only one click forward (or a fresh slide at its start) plays effects.
  const [previous, setPrevious] = useState<{ slide: number; step: number } | null>(null);
  const [playing, setPlaying] = useState<{ slide: number; step: number; token: number } | null>(null);
  if (!previous || previous.slide !== slide.number || previous.step !== step) {
    const forward = previous !== null && previous.slide === slide.number && step === previous.step + 1;
    const entering = (previous === null || previous.slide !== slide.number) && step === 0;
    setPrevious({ slide: slide.number, step });
    setPlaying(
      animate && (forward || entering) && Number.isFinite(step)
        ? { slide: slide.number, step, token: (playing?.token ?? 0) + 1 }
        : null,
    );
  }

  const hidden = slideStateAt(slide, step);
  const effects = new Map<string, AnimationEffect>();
  if (playing && playing.slide === slide.number && playing.step === step) {
    for (const effect of slide.steps[step] ?? []) effects.set(effect.target, effect);
  }

  const width = deck.width;
  const units: Units = {
    u: (emu) => `${(emu / width) * 100}cqw`,
    pt: (hundredths) => `${((hundredths / 100) * EMU_PER_PT * 100) / width}cqw`,
  };
  const context: RenderContext = { units, hidden, effects, token: playing?.token ?? 0 };

  return (
    <div
      className="slide-view"
      style={{
        aspectRatio: `${deck.width} / ${deck.height}`,
        background: paintCss(slide.background) ?? "#fff",
      }}
      aria-label={`Slide ${slide.number}`}
    >
      {/* React hoists this into <head> once, however many slides render. */}
      <link rel="stylesheet" href={OFFICE_FONTS_CSS} precedence="default" />
      {slide.elements.map((element) => renderElement(element, { x: 0, y: 0 }, context))}
    </div>
  );
});

type RenderContext = {
  units: Units;
  hidden: Set<string>;
  effects: Map<string, AnimationEffect>;
  token: number;
};

/* ------------------------------------------------------------- Animation */

function effectStyle(effect: AnimationEffect | undefined): CSSProperties | null {
  if (!effect) return null;
  const duration = Math.max(1, effect.duration);
  const timing = `${duration}ms ${effect.start}ms both`;
  const sub = effect.subtype;
  const direction = (distanceX: number, distanceY: number) => ({
    "--sv-dx": `${sub & 2 ? distanceX : sub & 8 ? -distanceX : 0}cqw`,
    "--sv-dy": `${sub & 4 ? distanceY : sub & 1 ? -distanceY : 0}cqw`,
  });
  const wipeFrom = () =>
    sub & 8
      ? "0 100% 0 0"
      : sub & 2
        ? "0 0 0 100%"
        : sub & 1
          ? "0 0 100% 0"
          : "100% 0 0 0";
  const id = effect.presetId;
  if (effect.presetClass === "entr") {
    if (id === 1) return { animation: `sv-fade-in 1ms ${effect.start}ms both` };
    if (id === 2) return { animation: `sv-fly-in ${timing} cubic-bezier(.2,.7,.3,1)`, ...direction(70, 60) } as CSSProperties;
    if (id === 22) return { animation: `sv-wipe-in ${timing} linear`, "--sv-clip": wipeFrom() } as CSSProperties;
    if ([21, 23, 31, 53, 55].includes(id)) return { animation: `sv-zoom-in ${timing} ease-out` };
    if (id === 42) return { animation: `sv-float-in ${timing} ease-out`, "--sv-dy": "6cqw" } as CSSProperties;
    if (id === 47) return { animation: `sv-float-in ${timing} ease-out`, "--sv-dy": "-6cqw" } as CSSProperties;
    if (id === 26) return { animation: `sv-bounce-in ${timing}` };
    return { animation: `sv-fade-in ${timing} ease-out` };
  }
  if (effect.presetClass === "exit") {
    if (id === 1) return { animation: `sv-fade-out 1ms ${effect.start}ms both` };
    if (id === 2) return { animation: `sv-fly-out ${timing} cubic-bezier(.7,0,.8,.3)`, ...direction(70, 60) } as CSSProperties;
    if (id === 22) return { animation: `sv-wipe-out ${timing} linear`, "--sv-clip": wipeFrom() } as CSSProperties;
    if ([21, 23, 31, 53, 55].includes(id)) return { animation: `sv-zoom-out ${timing} ease-in` };
    return { animation: `sv-fade-out ${timing} ease-in` };
  }
  if (effect.presetClass === "emph") return { animation: `sv-pulse ${timing} ease-in-out` };
  return null;
}

/** Visibility and animation for one animatable target. */
function targetStyle(target: string, context: RenderContext): { style: CSSProperties; key: string } {
  const effect = context.effects.get(target);
  const animation = effectStyle(effect);
  if (animation) return { style: animation, key: `${target}@${context.token}` };
  if (context.hidden.has(target)) return { style: { visibility: "hidden" }, key: target };
  return { style: {}, key: target };
}

/* -------------------------------------------------------------- Elements */

function renderElement(element: SlideElement, origin: { x: number; y: number }, context: RenderContext): ReactNode {
  const { u } = context.units;
  const { box } = element;
  const target = targetStyle(element.key, context);
  const inner: CSSProperties = {
    position: "absolute",
    inset: 0,
    transform: element.rotation ? `rotate(${element.rotation}deg)` : undefined,
  };

  let content: ReactNode = null;
  if (element.kind === "group") {
    content = element.children.map((child) => renderElement(child, { x: box.x, y: box.y }, context));
  } else if (element.kind === "image" && element.image) {
    content = renderImage(element, context);
  } else if (element.kind === "table" && element.table) {
    content = renderTable(element.table, context);
  } else if (element.kind === "placeholder-chart") {
    content = <div className="slide-view__chart">Chart</div>;
  } else {
    content = (
      <>
        {renderGeometry(element, context)}
        {element.text ? renderText(element.text, element.key, context) : null}
      </>
    );
  }

  return (
    <div
      key={target.key}
      className="slide-view__element"
      style={{
        left: u(box.x - origin.x),
        top: u(box.y - origin.y),
        width: u(box.w),
        height: u(box.h),
        ...target.style,
      }}
    >
      <div style={inner}>{content}</div>
    </div>
  );
}

function renderImage(element: SlideElement, context: RenderContext) {
  const image = element.image!;
  const crop = image.crop;
  const widthPct = crop ? 100 / Math.max(0.01, 1 - crop.l - crop.r) : 100;
  const heightPct = crop ? 100 / Math.max(0.01, 1 - crop.t - crop.b) : 100;
  const geometry = element.geometry?.kind === "preset" ? element.geometry.name : "rect";
  const radius =
    geometry === "ellipse" ? "50%" : geometry === "roundRect" ? context.units.u(Math.min(element.box.w, element.box.h) * 0.16667) : undefined;
  const line = element.line;
  const flip = `${element.flipH ? "scaleX(-1)" : ""} ${element.flipV ? "scaleY(-1)" : ""}`.trim();
  return (
    <div
      style={{
        position: "absolute",
        inset: 0,
        overflow: "hidden",
        borderRadius: radius,
        outline: line ? `${context.units.u(line.width)} solid ${line.color}` : undefined,
        transform: flip || undefined,
      }}
    >
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src={image.src}
        alt=""
        draggable={false}
        decoding="sync"
        style={{
          position: "absolute",
          left: crop ? `${-crop.l * widthPct}%` : 0,
          top: crop ? `${-crop.t * heightPct}%` : 0,
          width: `${widthPct}%`,
          height: `${heightPct}%`,
          maxWidth: "none",
        }}
      />
    </div>
  );
}

/* -------------------------------------------------------------- Geometry */

const OPEN_SHAPES = new Set([
  "line",
  "straightConnector1",
  "bentConnector2",
  "bentConnector3",
  "bentConnector4",
  "curvedConnector2",
  "curvedConnector3",
  "curvedConnector4",
  "arc",
  "leftBracket",
  "rightBracket",
  "leftBrace",
  "rightBrace",
  "bracketPair",
  "bracePair",
]);

function polygon(points: [number, number][]) {
  return `M${points.map(([x, y]) => `${x} ${y}`).join("L")}Z`;
}

function regular(sides: number, w: number, h: number, rotate = -Math.PI / 2) {
  const points: [number, number][] = [];
  for (let index = 0; index < sides; index += 1) {
    const angle = rotate + (index * 2 * Math.PI) / sides;
    points.push([w / 2 + (w / 2) * Math.cos(angle), h / 2 + (h / 2) * Math.sin(angle)]);
  }
  return polygon(points);
}

function star(points: number, w: number, h: number, inner: number) {
  const list: [number, number][] = [];
  for (let index = 0; index < points * 2; index += 1) {
    const angle = -Math.PI / 2 + (index * Math.PI) / points;
    const radius = index % 2 === 0 ? 1 : inner;
    list.push([w / 2 + (w / 2) * radius * Math.cos(angle), h / 2 + (h / 2) * radius * Math.sin(angle)]);
  }
  return polygon(list);
}

/** An SVG path for a PowerPoint preset shape, in the shape's own EMU box. */
export function presetPath(name: string, w: number, h: number, adj: Record<string, number>): string {
  const ss = Math.min(w, h);
  const a = (key: string, fallback: number) => (adj[key] ?? fallback) / 100000;
  switch (name) {
    case "rect":
    case "flowChartProcess":
    case "wedgeRectCallout":
    case "textBox":
      return polygon([[0, 0], [w, 0], [w, h], [0, h]]);
    case "roundRect":
    case "flowChartAlternateProcess":
    case "wedgeRoundRectCallout": {
      const r = ss * a("adj", 16667);
      return `M${r} 0H${w - r}A${r} ${r} 0 0 1 ${w} ${r}V${h - r}A${r} ${r} 0 0 1 ${w - r} ${h}H${r}A${r} ${r} 0 0 1 0 ${h - r}V${r}A${r} ${r} 0 0 1 ${r} 0Z`;
    }
    case "flowChartTerminator": {
      const r = Math.min(h / 2, w / 2);
      return `M${r} 0H${w - r}A${r} ${h / 2} 0 0 1 ${w - r} ${h}H${r}A${r} ${h / 2} 0 0 1 ${r} 0Z`;
    }
    case "snip1Rect": {
      const s = ss * a("adj", 16667);
      return polygon([[0, 0], [w - s, 0], [w, s], [w, h], [0, h]]);
    }
    case "round2SameRect": {
      const r = ss * a("adj1", 16667);
      return `M${r} 0H${w - r}A${r} ${r} 0 0 1 ${w} ${r}V${h}H0V${r}A${r} ${r} 0 0 1 ${r} 0Z`;
    }
    case "round1Rect": {
      const r = ss * a("adj", 16667);
      return `M0 0H${w - r}A${r} ${r} 0 0 1 ${w} ${r}V${h}H0Z`;
    }
    case "ellipse":
    case "flowChartConnector":
    case "wedgeEllipseCallout":
    case "cloud":
    case "cloudCallout":
      return `M0 ${h / 2}A${w / 2} ${h / 2} 0 1 1 ${w} ${h / 2}A${w / 2} ${h / 2} 0 1 1 0 ${h / 2}Z`;
    case "donut": {
      const t = ss * a("adj", 25000);
      const rx = w / 2 - t;
      const ry = h / 2 - t;
      return `M0 ${h / 2}A${w / 2} ${h / 2} 0 1 1 ${w} ${h / 2}A${w / 2} ${h / 2} 0 1 1 0 ${h / 2}ZM${t} ${h / 2}A${rx} ${ry} 0 1 0 ${w - t} ${h / 2}A${rx} ${ry} 0 1 0 ${t} ${h / 2}Z`;
    }
    case "triangle":
    case "flowChartExtract":
      return polygon([[w * a("adj", 50000), 0], [w, h], [0, h]]);
    case "rtTriangle":
      return polygon([[0, 0], [w, h], [0, h]]);
    case "diamond":
    case "flowChartDecision":
      return polygon([[w / 2, 0], [w, h / 2], [w / 2, h], [0, h / 2]]);
    case "parallelogram":
    case "flowChartInputOutput": {
      const s = Math.min(w, ss * a("adj", 25000));
      return polygon([[s, 0], [w, 0], [w - s, h], [0, h]]);
    }
    case "trapezoid": {
      const s = Math.min(w / 2, ss * a("adj", 25000));
      return polygon([[s, 0], [w - s, 0], [w, h], [0, h]]);
    }
    case "pentagon":
      return regular(5, w, h);
    case "hexagon": {
      const s = Math.min(w / 2, ss * a("adj", 25000));
      return polygon([[s, 0], [w - s, 0], [w, h / 2], [w - s, h], [s, h], [0, h / 2]]);
    }
    case "heptagon":
      return regular(7, w, h);
    case "octagon": {
      const s = ss * a("adj", 29289);
      return polygon([[s, 0], [w - s, 0], [w, s], [w, h - s], [w - s, h], [s, h], [0, h - s], [0, s]]);
    }
    case "decagon":
      return regular(10, w, h);
    case "star4":
      return star(4, w, h, 0.38);
    case "star5":
      return star(5, w, h, 0.38);
    case "star6":
      return star(6, w, h, 0.5);
    case "star8":
      return star(8, w, h, 0.6);
    case "plus":
    case "flowChartSummingJunction": {
      const s = ss * a("adj", 25000);
      return polygon([[s, 0], [w - s, 0], [w - s, s], [w, s], [w, h - s], [w - s, h - s], [w - s, h], [s, h], [s, h - s], [0, h - s], [0, s], [s, s]].map(([x, y]) => [x, y]) as [number, number][]);
    }
    case "homePlate": {
      const s = Math.min(w, ss * a("adj", 50000));
      return polygon([[0, 0], [w - s, 0], [w, h / 2], [w - s, h], [0, h]]);
    }
    case "chevron": {
      const s = Math.min(w, ss * a("adj", 50000));
      return polygon([[0, 0], [w - s, 0], [w, h / 2], [w - s, h], [0, h], [s, h / 2]]);
    }
    case "rightArrow":
    case "leftArrow":
    case "upArrow":
    case "downArrow": {
      const horizontal = name === "rightArrow" || name === "leftArrow";
      const length = horizontal ? w : h;
      const thickness = horizontal ? h : w;
      const shaft = thickness * a("adj1", 50000);
      const head = Math.min(length, ss * a("adj2", 50000));
      const top = (thickness - shaft) / 2;
      // Pointing right along x; transform for the others.
      const points: [number, number][] = [
        [0, top],
        [length - head, top],
        [length - head, 0],
        [length, thickness / 2],
        [length - head, thickness],
        [length - head, top + shaft],
        [0, top + shaft],
      ];
      const mapped = points.map(([x, y]): [number, number] => {
        if (name === "rightArrow") return [x, y];
        if (name === "leftArrow") return [w - x, y];
        if (name === "downArrow") return [y, x];
        return [y, h - x];
      });
      return polygon(mapped);
    }
    case "leftRightArrow": {
      const shaft = h * a("adj1", 50000);
      const head = Math.min(w / 2, ss * a("adj2", 50000));
      const top = (h - shaft) / 2;
      return polygon([[0, h / 2], [head, 0], [head, top], [w - head, top], [w - head, 0], [w, h / 2], [w - head, h], [w - head, top + shaft], [head, top + shaft], [head, h]]);
    }
    case "upDownArrow": {
      const shaft = w * a("adj1", 50000);
      const head = Math.min(h / 2, ss * a("adj2", 50000));
      const left = (w - shaft) / 2;
      return polygon([[w / 2, 0], [w, head], [left + shaft, head], [left + shaft, h - head], [w, h - head], [w / 2, h], [0, h - head], [left, h - head], [left, head], [0, head]]);
    }
    case "frame": {
      const t = ss * a("adj1", 12500);
      return `M0 0H${w}V${h}H0ZM${t} ${t}V${h - t}H${w - t}V${t}Z`;
    }
    case "can":
    case "flowChartMagneticDisk": {
      const ry = Math.min(h / 2, ss * a("adj", 25000) / 2);
      return `M0 ${ry}A${w / 2} ${ry} 0 0 1 ${w} ${ry}V${h - ry}A${w / 2} ${ry} 0 0 1 0 ${h - ry}ZM0 ${ry}A${w / 2} ${ry} 0 0 0 ${w} ${ry}`;
    }
    case "line":
    case "straightConnector1":
      return `M0 0L${w} ${h}`;
    case "bentConnector2":
      return `M0 0H${w}V${h}`;
    case "bentConnector3": {
      const x = w * a("adj1", 50000);
      return `M0 0H${x}V${h}H${w}`;
    }
    case "bentConnector4":
      return `M0 0H${w / 2}V${h / 2}H${w}V${h}`;
    case "curvedConnector2":
      return `M0 0C${w} 0 ${w} 0 ${w} ${h}`;
    case "curvedConnector3":
    case "curvedConnector4":
      return `M0 0C${w / 2} 0 ${w / 2} ${h} ${w} ${h}`;
    case "arc": {
      const start = ((adj.adj1 ?? 16200000) / 60000) * (Math.PI / 180);
      const end = ((adj.adj2 ?? 0) / 60000) * (Math.PI / 180);
      const sx = w / 2 + (w / 2) * Math.cos(start);
      const sy = h / 2 + (h / 2) * Math.sin(start);
      const ex = w / 2 + (w / 2) * Math.cos(end);
      const ey = h / 2 + (h / 2) * Math.sin(end);
      let sweep = end - start;
      if (sweep < 0) sweep += Math.PI * 2;
      return `M${sx} ${sy}A${w / 2} ${h / 2} 0 ${sweep > Math.PI ? 1 : 0} 1 ${ex} ${ey}`;
    }
    case "leftBracket": {
      const r = Math.min(h / 2, ss * a("adj", 8333));
      return `M${w} 0A${w} ${r} 0 0 0 0 ${r}V${h - r}A${w} ${r} 0 0 0 ${w} ${h}`;
    }
    case "rightBracket": {
      const r = Math.min(h / 2, ss * a("adj", 8333));
      return `M0 0A${w} ${r} 0 0 1 ${w} ${r}V${h - r}A${w} ${r} 0 0 1 0 ${h}`;
    }
    case "leftBrace": {
      const r = Math.min(h / 4, ss * a("adj1", 8333));
      const mid = h * a("adj2", 50000);
      return `M${w} 0A${w / 2} ${r} 0 0 0 ${w / 2} ${r}V${mid - r}A${w / 2} ${r} 0 0 1 0 ${mid}A${w / 2} ${r} 0 0 1 ${w / 2} ${mid + r}V${h - r}A${w / 2} ${r} 0 0 0 ${w} ${h}`;
    }
    case "rightBrace": {
      const r = Math.min(h / 4, ss * a("adj1", 8333));
      const mid = h * a("adj2", 50000);
      return `M0 0A${w / 2} ${r} 0 0 1 ${w / 2} ${r}V${mid - r}A${w / 2} ${r} 0 0 0 ${w} ${mid}A${w / 2} ${r} 0 0 0 ${w / 2} ${mid + r}V${h - r}A${w / 2} ${r} 0 0 1 0 ${h}`;
    }
    case "bracketPair": {
      const r = ss * a("adj", 16667);
      return `M${r} ${h}A${r} ${r} 0 0 1 0 ${h - r}V${r}A${r} ${r} 0 0 1 ${r} 0M${w - r} 0A${r} ${r} 0 0 1 ${w} ${r}V${h - r}A${r} ${r} 0 0 1 ${w - r} ${h}`;
    }
    case "bracePair": {
      const r = ss * a("adj", 8333);
      return `M${2 * r} ${h}A${r} ${r} 0 0 1 ${r} ${h - r}V${h / 2 + r}A${r} ${r} 0 0 0 0 ${h / 2}A${r} ${r} 0 0 0 ${r} ${h / 2 - r}V${r}A${r} ${r} 0 0 1 ${2 * r} 0M${w - 2 * r} 0A${r} ${r} 0 0 1 ${w - r} ${r}V${h / 2 - r}A${r} ${r} 0 0 0 ${w} ${h / 2}A${r} ${r} 0 0 0 ${w - r} ${h / 2 + r}V${h - r}A${r} ${r} 0 0 1 ${w - 2 * r} ${h}`;
    }
    case "heart":
      return `M${w / 2} ${h * 0.25}C${w / 2} 0 0 0 0 ${h * 0.3}C0 ${h * 0.6} ${w / 2} ${h * 0.8} ${w / 2} ${h}C${w / 2} ${h * 0.8} ${w} ${h * 0.6} ${w} ${h * 0.3}C${w} 0 ${w / 2} 0 ${w / 2} ${h * 0.25}Z`;
    default:
      return polygon([[0, 0], [w, 0], [w, h], [0, h]]);
  }
}

const MARKERS: Record<string, string> = {
  triangle: "M0 0L10 5L0 10Z",
  arrow: "M0 0L10 5L0 10",
  stealth: "M0 0L10 5L0 10L3 5Z",
  diamond: "M0 5L5 0L10 5L5 10Z",
  oval: "M0 5A5 5 0 1 0 10 5A5 5 0 1 0 0 5Z",
};

function svgPaint(paint: Paint | null, id: string): { fill: string; defs: ReactNode } {
  if (!paint) return { fill: "none", defs: null };
  if (paint.kind === "solid") return { fill: paint.color, defs: null };
  if (paint.kind === "image") {
    return {
      fill: `url(#${id})`,
      defs: (
        <pattern id={id} patternContentUnits="objectBoundingBox" width="1" height="1">
          <image href={paint.src} width="1" height="1" preserveAspectRatio="none" />
        </pattern>
      ),
    };
  }
  const stops = paint.stops.map((stop, index) => <stop key={index} offset={`${stop.pos}%`} stopColor={stop.color} />);
  return {
    fill: `url(#${id})`,
    defs: paint.radial ? (
      <radialGradient id={id}>{stops}</radialGradient>
    ) : (
      <linearGradient id={id} gradientTransform={`rotate(${paint.angle} 0.5 0.5)`}>
        {stops}
      </linearGradient>
    ),
  };
}

function renderGeometry(element: SlideElement, context: RenderContext): ReactNode {
  const { geometry, fill, line, box } = element;
  if (!geometry && !fill && !line) return null;
  const w = Math.max(box.w, 1);
  const h = Math.max(box.h, 1);
  const lineWidth = line ? Math.max(line.width, 3175) : 0;
  const pad = lineWidth * 6 + 12700;
  const { u } = context.units;
  const id = `sv-${element.key.replace(/[^a-z0-9-]/gi, "")}-${Math.round(box.x)}`;
  const paths: { d: string; fill: boolean; stroke: boolean }[] = [];
  let open = false;
  if (!geometry || geometry.kind === "preset") {
    const name = geometry?.name ?? "rect";
    open = OPEN_SHAPES.has(name);
    paths.push({ d: presetPath(name, w, h, geometry?.adj ?? {}), fill: !open, stroke: true });
  } else {
    for (const custom of geometry.paths) {
      const sx = custom.w ? w / custom.w : 1;
      const sy = custom.h ? h / custom.h : 1;
      const d = custom.commands
        .map(([command, ...values]) => {
          if (command === "A") {
            const [rx, ry, rotation, large, sweep, x, y] = values;
            return `A${rx * sx} ${ry * sy} ${rotation} ${large} ${sweep} ${x * sx} ${y * sy}`;
          }
          return command + values.map((value, index) => (index % 2 === 0 ? value * sx : value * sy)).join(" ");
        })
        .join("");
      paths.push({ d, fill: custom.fill, stroke: custom.stroke });
    }
  }
  const paint = svgPaint(fill, `${id}-fill`);
  const markerId = (end: "head" | "tail") => `${id}-${end}`;
  const marker = (type: string | null, end: "head" | "tail", style: LineStyle) =>
    type ? (
      <marker
        id={markerId(end)}
        viewBox="0 0 10 10"
        refX={type === "arrow" || type === "triangle" || type === "stealth" ? 8 : 5}
        refY="5"
        markerWidth="3.2"
        markerHeight="3.2"
        orient={end === "head" ? "auto-start-reverse" : "auto"}
        markerUnits="strokeWidth"
      >
        <path
          d={MARKERS[type] ?? MARKERS.triangle}
          fill={type === "arrow" ? "none" : style.color}
          stroke={style.color}
          strokeWidth={type === "arrow" ? 1.6 : 0}
        />
      </marker>
    ) : null;
  const flip = `${element.flipH ? "scaleX(-1)" : ""} ${element.flipV ? "scaleY(-1)" : ""}`.trim();
  return (
    <svg
      className="slide-view__shape"
      viewBox={`${-pad} ${-pad} ${w + pad * 2} ${h + pad * 2}`}
      style={{
        left: u(-pad),
        top: u(-pad),
        width: u(w + pad * 2),
        height: u(h + pad * 2),
        transform: flip || undefined,
      }}
      aria-hidden="true"
    >
      <defs>
        {paint.defs}
        {line ? marker(line.head, "head", line) : null}
        {line ? marker(line.tail, "tail", line) : null}
      </defs>
      {paths.map((item, index) => {
        return (
          <path
            key={index}
            d={item.d}
            fill={item.fill && !open ? paint.fill : "none"}
            stroke={line && item.stroke ? line.color : "none"}
            strokeWidth={lineWidth}
            strokeDasharray={line?.dash ? line.dash.split(" ").map((value) => Number(value) * lineWidth).join(" ") : undefined}
            strokeLinejoin="round"
            markerStart={line?.head ? `url(#${markerId("head")})` : undefined}
            markerEnd={line?.tail ? `url(#${markerId("tail")})` : undefined}
          />
        );
      })}
    </svg>
  );
}

/* ------------------------------------------------------------------ Text */

function numberLabel(scheme: string, value: number) {
  const roman = (input: number) => {
    const table: [number, string][] = [[1000, "m"], [900, "cm"], [500, "d"], [400, "cd"], [100, "c"], [90, "xc"], [50, "l"], [40, "xl"], [10, "x"], [9, "ix"], [5, "v"], [4, "iv"], [1, "i"]];
    let rest = input;
    let out = "";
    for (const [amount, letters] of table) {
      while (rest >= amount) {
        out += letters;
        rest -= amount;
      }
    }
    return out;
  };
  const alpha = (input: number) => String.fromCharCode(96 + (((input - 1) % 26) + 1));
  let core = String(value);
  if (scheme.startsWith("alphaLc")) core = alpha(value);
  else if (scheme.startsWith("alphaUc")) core = alpha(value).toUpperCase();
  else if (scheme.startsWith("romanLc")) core = roman(value);
  else if (scheme.startsWith("romanUc")) core = roman(value).toUpperCase();
  if (scheme.endsWith("ParenBoth")) return `(${core})`;
  if (scheme.endsWith("ParenR")) return `${core})`;
  if (scheme.endsWith("Plain")) return core;
  return `${core}.`;
}

function spacing(value: { pct?: number; pts?: number } | null | undefined, units: Units) {
  if (!value) return undefined;
  if (value.pts !== undefined) return units.pt(value.pts * 100);
  if (value.pct !== undefined) return `${value.pct * 1.2}em`;
  return undefined;
}

function runStyle(run: Run, scale: number, units: Units): CSSProperties {
  const size = run.size * scale * (run.baseline ? 0.66 : 1);
  return {
    fontSize: units.pt(size),
    fontWeight: run.bold ? 700 : 400,
    fontStyle: run.italic ? "italic" : undefined,
    textDecoration: [run.underline ? "underline" : "", run.strike ? "line-through" : ""].filter(Boolean).join(" ") || undefined,
    color: run.color ?? undefined,
    fontFamily: run.font ? fontStack(run.font) : undefined,
    verticalAlign: run.baseline > 0 ? "super" : run.baseline < 0 ? "sub" : undefined,
    lineHeight: run.baseline ? 0 : undefined,
    letterSpacing: run.spacing ? units.pt(run.spacing) : undefined,
    textTransform: run.caps ? "uppercase" : undefined,
    background: run.highlight ?? undefined,
  };
}

function renderParagraph(paragraph: Paragraph, body: TextBody, shapeKey: string, context: RenderContext) {
  const { units } = context;
  const scale = body.fontScale;
  const firstRun = paragraph.runs.find((run) => run.text.length > 0);
  const baseSize = (firstRun?.size ?? paragraph.endSize) * scale;
  const lineHeight = paragraph.lineSpacing?.pts !== undefined
    ? units.pt(paragraph.lineSpacing.pts * 100)
    : String((paragraph.lineSpacing?.pct ?? 1) * 1.2 * (1 - body.lineReduction));
  const target = targetStyle(`${shapeKey}#${paragraph.index}`, context);
  const empty = !paragraph.runs.some((run) => run.text.length > 0);
  const bullet = paragraph.bullet;
  const hanging = paragraph.indent < 0 ? -paragraph.indent : 0;
  let bulletNode: ReactNode = null;
  if (bullet) {
    const label = bullet.kind === "char" ? bullet.char : numberLabel(bullet.scheme, bullet.startAt);
    bulletNode = (
      <span
        className="slide-view__bullet"
        style={{
          width: hanging ? units.u(hanging) : undefined,
          paddingRight: hanging ? undefined : "0.4em",
          color: bullet.color ?? undefined,
          fontSize: `${bullet.sizePct}%`,
          fontFamily: bullet.kind === "char" && bullet.font ? fontStack(bullet.font) : undefined,
        }}
      >
        {label}
      </span>
    );
  }
  return (
    <p
      key={target.key}
      className="slide-view__paragraph"
      style={{
        textAlign: paragraph.align,
        paddingLeft: units.u(paragraph.marL),
        textIndent: units.u(paragraph.indent),
        marginTop: spacing(paragraph.spaceBefore, units),
        marginBottom: spacing(paragraph.spaceAfter, units),
        fontSize: units.pt(baseSize),
        lineHeight,
        ...target.style,
      }}
    >
      {bulletNode}
      {empty ? (
        <span style={{ fontSize: units.pt(paragraph.endSize * scale) }}>{" "}</span>
      ) : (
        paragraph.runs.map((run, index) =>
          run.br ? <br key={index} /> : (
            <span key={index} style={runStyle(run, scale, units)}>
              {run.text}
            </span>
          ),
        )
      )}
    </p>
  );
}

function renderText(body: TextBody, shapeKey: string, context: RenderContext, flow = false): ReactNode {
  const { u } = context.units;
  const [left, top, right, bottom] = body.insets;
  return (
    <div
      className={`slide-view__text ${flow ? "slide-view__text--flow" : ""}`}
      style={{
        padding: `${u(top)} ${u(right)} ${u(bottom)} ${u(left)}`,
        justifyContent: body.anchor === "ctr" ? "center" : body.anchor === "b" ? "flex-end" : "flex-start",
        whiteSpace: body.wrap ? "pre-wrap" : "pre",
        writingMode: body.vertical ? "vertical-rl" : undefined,
      }}
    >
      {body.paragraphs.map((paragraph) => renderParagraph(paragraph, body, shapeKey, context))}
    </div>
  );
}

/* ----------------------------------------------------------------- Table */

function renderTable(table: TableModel, context: RenderContext) {
  const { u } = context.units;
  const border = (line: LineStyle | null) => (line ? `${u(Math.max(line.width, 6350))} solid ${line.color}` : undefined);
  return (
    <table className="slide-view__table">
      <colgroup>
        {table.columns.map((width, index) => (
          <col key={index} style={{ width: u(width) }} />
        ))}
      </colgroup>
      <tbody>
        {table.rows.map((row, rowIndex) => (
          <tr key={rowIndex} style={{ height: u(row.height) }}>
            {row.cells.map((cell, cellIndex) =>
              cell.merged ? null : (
                <td
                  key={cellIndex}
                  colSpan={cell.colSpan > 1 ? cell.colSpan : undefined}
                  rowSpan={cell.rowSpan > 1 ? cell.rowSpan : undefined}
                  style={{
                    background: paintCss(cell.fill),
                    borderLeft: border(cell.borders.l),
                    borderRight: border(cell.borders.r),
                    borderTop: border(cell.borders.t),
                    borderBottom: border(cell.borders.b),
                    verticalAlign: cell.text?.anchor === "ctr" ? "middle" : cell.text?.anchor === "b" ? "bottom" : "top",
                  }}
                >
                  {cell.text ? renderText(cell.text, `table-${rowIndex}-${cellIndex}`, context, true) : null}
                </td>
              ),
            )}
          </tr>
        ))}
      </tbody>
    </table>
  );
}
