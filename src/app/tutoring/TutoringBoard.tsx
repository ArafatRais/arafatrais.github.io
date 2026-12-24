"use client";

import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import qrcode from "qrcode-generator";
import type {
  ChangeEvent,
  CSSProperties,
  FormEvent,
  KeyboardEvent,
  MouseEvent as ReactMouseEvent,
  PointerEvent,
  TouchEvent,
  WheelEvent,
} from "react";
import type * as Y from "yjs";
import { createPeerSync } from "./peerSync";
import { EMU_PER_PT, isPowerPointFile, readPowerPoint, type Deck } from "./pptx";
import { ReferenceWindow } from "./ReferenceWindow";
import { allBold, dropStyle, remapRuns, removeChars, richSegments, styleRange } from "./richText";
import type { TextRun } from "./richText";
import { scribbleSwings, strokesUnderScribble } from "./scribble";
import { SlideView, slideClicks } from "./SlideView";
import {
  createStudentCode,
  deleteLesson,
  fileKeyFor,
  getLesson,
  keepStorage,
  lessonIdFor,
  listLessons,
  markSaved,
  wasSaved,
  loadFile,
  loadStudents,
  loadWorkspace,
  saveFile,
  saveLesson,
  saveStudents,
  saveWorkspace,
} from "./lessonStore";
import type { LessonRecord, SavedStudent, StoredDocument, WorkspaceData } from "./lessonStore";
import type { PeerSync, PeerTransport, Presence } from "./peerSync";

type Tool = "select" | "pen" | "highlighter" | "eraser" | "laser" | "text" | "shape";
type ShapeKind = "line" | "arrow" | "rect" | "ellipse";
type PaperStyle = "plain" | "lined" | "grid" | "graph";
/** Per document: notes paper, and the pages deleted from view (their numbers in the file). */
type PaperMeta = { style: PaperStyle; pages: number; removed?: number[] };
type EraserMode = "standard" | "stroke";
type LaserMode = "line" | "dot";
type Role = "tutor" | "student";
type DocumentKind = "sample" | "blank" | "pdf" | "slides";

const PPTX_TYPE = "application/vnd.openxmlformats-officedocument.presentationml.presentation";
const fileTypeFor = (name: string) => (isPowerPointFile(name) ? PPTX_TYPE : "application/pdf");
type ConnectionStatus = "starting" | "pairing" | "connected" | "offline";
type StudentViewMode = "follow" | "free";

type Point = {
  x: number;
  y: number;
};

/**
 * The part of one page the tutor can see, as fractions of that page. Screens
 * differ in size, so the student fits this area to their own screen rather
 * than copying pixel offsets.
 */
type FollowView = {
  documentId: string;
  page: number;
  x: number;
  y: number;
  w: number;
  h: number;
};

/** Pages in the student's follow view are laid out at this width, then scaled. */
const FOLLOW_PAGE_WIDTH = 730;
const FOLLOW_MAX_ZOOM = 4;
const BOARD_MIN_ZOOM = 0.6;
const BOARD_MAX_ZOOM = 3;

function readFollowView(value: unknown): FollowView | null {
  if (!value || typeof value !== "object") return null;
  const view = value as Partial<FollowView>;
  const numbers = [view.page, view.x, view.y, view.w, view.h];
  if (typeof view.documentId !== "string" || numbers.some((item) => !Number.isFinite(item))) {
    return null;
  }
  const x = Math.min(1, Math.max(0, view.x as number));
  const y = Math.min(1, Math.max(0, view.y as number));
  return {
    documentId: view.documentId,
    page: Math.max(1, Math.round(view.page as number)),
    x,
    y,
    w: Math.min(1 - x, Math.max(0.05, view.w as number)),
    h: Math.min(1 - y, Math.max(0.05, view.h as number)),
  };
}

type DocumentPlace = { page: number; offset: number };

type FollowLayout = {
  fit: number;
  scale: number;
  x: number;
  y: number;
  centerX: number;
  centerY: number;
  pan: { x: number; y: number };
};

/**
 * Fit the tutor's area into the student's stage, then apply the student's
 * own zoom and drag. Dragging is kept inside the tutor's area.
 */
function computeFollowLayout(
  view: Pick<FollowView, "x" | "y" | "w" | "h">,
  stage: { width: number; height: number },
  pageAspect: number,
  zoom: number,
  pan: { x: number; y: number },
): FollowLayout | null {
  if (stage.width <= 0 || stage.height <= 0) return null;
  const pageWidth = FOLLOW_PAGE_WIDTH;
  const pageHeight = FOLLOW_PAGE_WIDTH * pageAspect;
  const areaX = view.x * pageWidth;
  const areaY = view.y * pageHeight;
  const areaWidth = Math.max(1, view.w * pageWidth);
  const areaHeight = Math.max(1, view.h * pageHeight);
  const fit = Math.min(stage.width / areaWidth, stage.height / areaHeight);
  const scale = fit * zoom;
  const centerX = areaX + areaWidth / 2;
  const centerY = areaY + areaHeight / 2;
  const clampAxis = (center: number, offset: number, start: number, size: number, half: number) =>
    size > half * 2 ? Math.min(start + size - half, Math.max(start + half, center + offset)) - center : 0;
  const panX = clampAxis(centerX, pan.x, areaX, areaWidth, stage.width / (2 * scale));
  const panY = clampAxis(centerY, pan.y, areaY, areaHeight, stage.height / (2 * scale));
  return {
    fit,
    scale,
    x: stage.width / 2 - (centerX + panX) * scale,
    y: stage.height / 2 - (centerY + panY) * scale,
    centerX,
    centerY,
    pan: { x: panX, y: panY },
  };
}

type TouchPointList = {
  length: number;
  [index: number]: { clientX: number; clientY: number };
};

type Annotation = {
  id: string;
  documentId: string;
  page: number;
  points: Point[];
  color: string;
  width: number;
  opacity: number;
  author: Role;
  segments?: Point[][];
  kind?: "ink" | "laser";
  laserMode?: LaserMode;
  laserFadeUntil?: number;
};

type LaserStroke = {
  id: string;
  documentId: string;
  page: number;
  points: Point[];
  mode: LaserMode;
  author: Role;
};

type PageImage = {
  id: string;
  documentId: string;
  page: number;
  src: string;
  name: string;
  x: number;
  y: number;
  width: number;
  height: number;
  author: Role;
};

type TextBox = {
  id: string;
  documentId: string;
  page: number;
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
  color: string;
  fontSize: number;
  author: Role;
  /** The whole box in bold. */
  bold?: boolean;
  /** Bold or coloured parts of the text. */
  styles?: TextRun[];
  /** Distance between lines, as a multiple of the font size. */
  lineSpacing?: number;
};

type BoardSnapshot = {
  annotations: Annotation[];
  images: PageImage[];
  textBoxes: TextBox[];
};

type OpenDocument = {
  id: string;
  kind: DocumentKind;
  name: string;
  file?: File;
  document?: PdfDocument;
  /** A PowerPoint deck, read in the browser. */
  deck?: Deck;
  pageCount: number;
};

type SelectionBounds = {
  x: number;
  y: number;
  width: number;
  height: number;
};

type RasterPdfPage = {
  bytes: Uint8Array;
  width: number;
  height: number;
  pixelWidth: number;
  pixelHeight: number;
};

type RenderedPdfPage = {
  page: number;
  src: string;
  /** A small copy for the page list and while the full page loads. */
  thumb?: string;
  width: number;
  height: number;
};

type PdfPage = {
  getViewport: (options: { scale: number }) => {
    width: number;
    height: number;
  };
  render: (options: {
    canvasContext: CanvasRenderingContext2D;
    viewport: { width: number; height: number };
    transform?: number[];
  }) => { promise: Promise<void>; cancel: () => void };
};

type PdfDocument = {
  numPages: number;
  getPage: (pageNumber: number) => Promise<PdfPage>;
};

type SyncContext = {
  doc: Y.Doc;
  provider: PeerSync;
  session: Y.Map<unknown>;
  annotations: Y.Map<unknown>;
  images: Y.Map<unknown>;
  textBoxes: Y.Map<unknown>;
  pdfMeta: Y.Map<unknown>;
  paper: Y.Map<unknown>;
  pdfChunks: Y.Map<unknown>;
  liveStrokes: Y.Map<unknown>;
};

const SAMPLE_DOCUMENT: OpenDocument = {
  id: "sample",
  kind: "sample",
  name: "Sample tutoring worksheet",
  pageCount: 1,
};

const DEFAULT_PAPER = { width: 612, height: 792 };
const TUTOR_INK = "#111111";
const STUDENT_INK = "#386b8c";
const TEXT_SIZE_STEPS = [0.016, 0.019, 0.022, 0.026, 0.031, 0.037, 0.044, 0.052, 0.062];
const LINE_SPACING = 1.25;
const LINE_SPACING_MIN = 0.8;
const LINE_SPACING_MAX = 5;
const TEXT_SIZE_MIN = TEXT_SIZE_STEPS[0];
const TEXT_SIZE_MAX = TEXT_SIZE_STEPS[TEXT_SIZE_STEPS.length - 1];
const SESSION_STORAGE_KEY = "arafatrais-tutoring-session-code";
const PDF_STORAGE_KEY = "arafatrais-tutoring-pdf";
const BOARD_STORAGE_KEY = "arafatrais-tutoring-board-state";
const SAMPLE_DISMISSED_KEY = "arafatrais-tutoring-sample-dismissed";

function createSessionCode() {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  return Array.from({ length: 6 }, () =>
    alphabet[Math.floor(Math.random() * alphabet.length)],
  ).join("");
}

function arrayBufferToBase64(buffer: ArrayBuffer) {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = "";

  for (let index = 0; index < bytes.length; index += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunkSize));
  }

  return btoa(binary);
}

function base64ToArrayBuffer(value: string) {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);

  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }

  return bytes.buffer;
}

function dataUrlToBytes(value: string) {
  return new Uint8Array(base64ToArrayBuffer(value.split(",")[1] ?? ""));
}

const plainFileName = (name: string) => name.replace(/\.(pdf|pptx?)$/i, "");

/** The nearest page after (or before) `page` that has not been deleted. */
function nextShownPage(page: number, direction: 1 | -1, count: number, removed: readonly number[] = []) {
  for (let next = page + direction; next >= 1 && next <= count; next += direction) {
    if (!removed.includes(next)) return next;
  }
  return null;
}

function getExportFileName(customName: string, documentName: string) {
  const requestedName = customName.trim();
  const baseName = requestedName || plainFileName(documentName);
  const safeName = baseName.replace(/[\\/:*?"<>|]+/g, "-").trim();
  return `${safeName.replace(/\.pdf$/i, "") || "annotated-document"}.pdf`;
}

function buildRasterPdf(pages: RasterPdfPage[]) {
  const encoder = new TextEncoder();
  const objects: Uint8Array[] = [];
  const pageIds: number[] = [];
  const object = (id: number, value: Uint8Array) => {
    objects[id] = value;
  };

  object(1, encoder.encode("<< /Type /Catalog /Pages 2 0 R >>"));

  pages.forEach((page, index) => {
    const pageId = 3 + index * 3;
    const imageId = pageId + 1;
    const contentId = pageId + 2;
    pageIds.push(pageId);
    object(
      pageId,
      encoder.encode(
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${page.width} ${page.height}] /Resources << /XObject << /Im0 ${imageId} 0 R >> >> /Contents ${contentId} 0 R >>`,
      ),
    );
    object(
      imageId,
      new Uint8Array([
        ...encoder.encode(
          `<< /Type /XObject /Subtype /Image /Width ${page.pixelWidth} /Height ${page.pixelHeight} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${page.bytes.length} >>\nstream\n`,
        ),
        ...page.bytes,
        ...encoder.encode("\nendstream"),
      ]),
    );
    object(
      contentId,
      (() => {
        const content = encoder.encode(
          `q ${page.width} 0 0 ${page.height} 0 0 cm /Im0 Do Q`,
        );
        return new Uint8Array([
          ...encoder.encode(`<< /Length ${content.length} >>\nstream\n`),
          ...content,
          ...encoder.encode("\nendstream"),
        ]);
      })(),
    );
  });

  object(
    2,
    encoder.encode(
      `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pageIds.length} >>`,
    ),
  );

  const chunks: Uint8Array[] = [encoder.encode("%PDF-1.4\n% tutoring board\n")];
  const offsets = new Array(objects.length).fill(0) as number[];
  let offset = chunks[0].length;
  for (let id = 1; id < objects.length; id += 1) {
    const body = objects[id] ?? encoder.encode("");
    const prefix = encoder.encode(`${id} 0 obj\n`);
    const suffix = encoder.encode("\nendobj\n");
    offsets[id] = offset;
    chunks.push(prefix, body, suffix);
    offset += prefix.length + body.length + suffix.length;
  }

  const xrefOffset = offset;
  const xref = [
    `xref\n0 ${objects.length}`,
    "0000000000 65535 f ",
    ...offsets.slice(1).map((entry) => `${String(entry).padStart(10, "0")} 00000 n `),
    `trailer\n<< /Size ${objects.length} /Root 1 0 R >>`,
    `startxref\n${xrefOffset}`,
    "%%EOF",
  ].join("\n");
  chunks.push(encoder.encode(xref));

  const totalLength = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const output = new Uint8Array(totalLength);
  let cursor = 0;
  chunks.forEach((chunk) => {
    output.set(chunk, cursor);
    cursor += chunk.length;
  });
  return output;
}

// Boards saved before lesson history lived in localStorage. Move them over once.
async function migrateLegacyBoard(): Promise<WorkspaceData | undefined> {
  const storedBoard = window.localStorage.getItem(BOARD_STORAGE_KEY);
  const storedPdf = window.localStorage.getItem(PDF_STORAGE_KEY);
  if (!storedBoard && !storedPdf) return undefined;
  try {
    const board = storedBoard ? (JSON.parse(storedBoard) as Partial<BoardSnapshot>) : {};
    const documents: WorkspaceData["documents"] = [];
    if (window.localStorage.getItem(SAMPLE_DISMISSED_KEY) !== "true") {
      documents.push({ id: SAMPLE_DOCUMENT.id, kind: "sample", name: SAMPLE_DOCUMENT.name });
    }
    let activeDocumentId = documents[0]?.id ?? "";
    if (storedPdf) {
      const pdf = JSON.parse(storedPdf) as { name?: string; documentId?: string; base64?: string };
      if (pdf.name && pdf.base64) {
        const file = new File([base64ToArrayBuffer(pdf.base64)], pdf.name, {
          type: "application/pdf",
        });
        const fileKey = fileKeyFor(file);
        await saveFile(fileKey, file);
        const id = pdf.documentId || createDocumentId();
        documents.push({ id, kind: "pdf", name: pdf.name, fileKey });
        activeDocumentId = id;
      }
    }
    window.localStorage.removeItem(BOARD_STORAGE_KEY);
    window.localStorage.removeItem(PDF_STORAGE_KEY);
    return {
      documents,
      activeDocumentId,
      annotations: Array.isArray(board.annotations) ? board.annotations : [],
      images: Array.isArray(board.images) ? board.images : [],
      textBoxes: Array.isArray(board.textBoxes) ? board.textBoxes : [],
      paper: {},
    };
  } catch {
    return undefined;
  }
}

function createAnnotationId() {
  return `stroke-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function createImageId() {
  return `image-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

/** A bullet point at the start of a line of text. */
const BULLET = "•  ";

function createTextBoxId() {
  return `text-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function createDocumentId() {
  return `document-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function clamp(value: number) {
  return Math.min(1, Math.max(0, value));
}

// Evenly spaced samples along a straight line, so the eraser and selection
// can hit any part of it (they test against stroke points).
function sampleLine(start: Point, end: Point, spacing = 0.004) {
  const steps = Math.max(1, Math.ceil(Math.hypot(end.x - start.x, end.y - start.y) / spacing));
  return Array.from({ length: steps + 1 }, (_, index) => ({
    x: start.x + ((end.x - start.x) * index) / steps,
    y: start.y + ((end.y - start.y) * index) / steps,
  }));
}

// Shapes are stored as ordinary ink segments, so the eraser, selection,
// undo and PDF export all work on them without special cases.
function shapeSegments(
  kind: ShapeKind,
  start: Point,
  rawEnd: Point,
  aspect: number,
  constrain: boolean,
): Point[][] {
  let end = rawEnd;
  if (constrain) {
    const dx = rawEnd.x - start.x;
    const dy = (rawEnd.y - start.y) * aspect;
    if (kind === "line" || kind === "arrow") {
      const angle = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4);
      const length = Math.hypot(dx, dy);
      end = { x: start.x + Math.cos(angle) * length, y: start.y + (Math.sin(angle) * length) / aspect };
    } else {
      const size = Math.max(Math.abs(dx), Math.abs(dy));
      end = {
        x: start.x + Math.sign(dx || 1) * size,
        y: start.y + (Math.sign(dy || 1) * size) / aspect,
      };
    }
  }
  if (kind === "line") return [sampleLine(start, end)];
  if (kind === "arrow") {
    const dx = end.x - start.x;
    const dy = (end.y - start.y) * aspect;
    const length = Math.hypot(dx, dy);
    const head = Math.min(0.035, length * 0.4);
    const angle = Math.atan2(dy, dx);
    const wing = (offset: number) => ({
      x: end.x - Math.cos(angle + offset) * head,
      y: end.y - (Math.sin(angle + offset) * head) / aspect,
    });
    return [sampleLine(start, end), [wing(0.5), end, wing(-0.5)]];
  }
  if (kind === "rect") {
    const corners = [
      start,
      { x: end.x, y: start.y },
      end,
      { x: start.x, y: end.y },
      start,
    ];
    return [
      corners.slice(1).flatMap((corner, index) =>
        sampleLine(corners[index], corner).slice(index === 0 ? 0 : 1),
      ),
    ];
  }
  const center = { x: (start.x + end.x) / 2, y: (start.y + end.y) / 2 };
  const radiusX = Math.abs(end.x - start.x) / 2;
  const radiusY = Math.abs(end.y - start.y) / 2;
  return [
    Array.from({ length: 73 }, (_, index) => {
      const angle = (index / 72) * Math.PI * 2;
      return { x: center.x + Math.cos(angle) * radiusX, y: center.y + Math.sin(angle) * radiusY };
    }),
  ];
}

// Paper ruling, in fractions of page width so screen and export match.
const PAPER_SPACING = { lined: 0.034, grid: 0.034, graph: 0.0167 } as const;

function drawPaperRuling(
  context: CanvasRenderingContext2D,
  style: PaperStyle,
  width: number,
  height: number,
) {
  if (style === "plain") return;
  const step = PAPER_SPACING[style] * width;
  context.save();
  const line = (x1: number, y1: number, x2: number, y2: number, color: string, lineWidth: number) => {
    context.strokeStyle = color;
    context.lineWidth = lineWidth;
    context.beginPath();
    context.moveTo(x1, y1);
    context.lineTo(x2, y2);
    context.stroke();
  };
  if (style === "lined") {
    for (let y = step * 3; y < height; y += step) line(0, y, width, y, "#c9d6e4", 1.2);
    line(width * 0.1, 0, width * 0.1, height, "#ecb4b4", 1.2);
  } else {
    let index = 0;
    for (let x = 0; x < width; x += step, index += 1) {
      const major = style === "graph" && index % 5 === 0;
      line(x, 0, x, height, major ? "#a9c4dc" : "#d8e2ec", major ? 1.4 : 0.8);
    }
    index = 0;
    for (let y = 0; y < height; y += step, index += 1) {
      const major = style === "graph" && index % 5 === 0;
      line(0, y, width, y, major ? "#a9c4dc" : "#d8e2ec", major ? 1.4 : 0.8);
    }
  }
  context.restore();
}

function round(value: number) {
  return Math.round(value * 100000) / 100000;
}

// Draws a stroke through the midpoints of its samples with quadratic curves,
// which reads as smooth handwriting instead of a jagged polyline.
function strokePath(points: Point[]) {
  if (points.length === 0) return "";
  const [first] = points;
  if (points.length === 1) {
    return `M ${round(first.x)} ${round(first.y)} l 0.0001 0`;
  }
  if (points.length === 2) {
    return `M ${round(first.x)} ${round(first.y)} L ${round(points[1].x)} ${round(points[1].y)}`;
  }
  let path = `M ${round(first.x)} ${round(first.y)}`;
  for (let index = 1; index < points.length - 1; index += 1) {
    const current = points[index];
    const next = points[index + 1];
    path += ` Q ${round(current.x)} ${round(current.y)} ${round((current.x + next.x) / 2)} ${round((current.y + next.y) / 2)}`;
  }
  const last = points[points.length - 1];
  return `${path} L ${round(last.x)} ${round(last.y)}`;
}

/**
 * Stroke stabilisation. Pen positions arrive in whole screen pixels, so a
 * stroke drawn small and viewed larger shows pixel "staircases". Each point is
 * averaged with its neighbours along the stroke (a Gaussian over arc length,
 * measured in screen pixels). The window narrows towards both ends, so a
 * stroke still starts and stops exactly where the pen did.
 *
 * `pixel` is one screen pixel in page-width units; `aspect` is page height
 * divided by page width, since x and y are fractions of different lengths.
 */
function smoothStroke(points: Point[], pixel: number, aspect: number, strengthPx = 2.4): Point[] {
  const count = points.length;
  if (count < 3 || pixel <= 0) return points;
  const sigma = strengthPx * pixel;
  const along = [0];
  for (let index = 1; index < count; index += 1) {
    const dx = points[index].x - points[index - 1].x;
    const dy = (points[index].y - points[index - 1].y) * aspect;
    along.push(along[index - 1] + Math.hypot(dx, dy));
  }
  const total = along[count - 1];
  return points.map((point, index) => {
    const reach = Math.min(sigma * 3, along[index], total - along[index]);
    if (reach < pixel * 0.5) return point;
    const spread = reach / 3;
    let sumX = 0;
    let sumY = 0;
    let sumWeight = 0;
    const add = (other: Point, distance: number) => {
      const weight = Math.exp(-(distance * distance) / (2 * spread * spread));
      sumX += other.x * weight;
      sumY += other.y * weight;
      sumWeight += weight;
    };
    for (let back = index; back >= 0 && along[index] - along[back] <= reach; back -= 1) {
      add(points[back], along[index] - along[back]);
    }
    for (let ahead = index + 1; ahead < count && along[ahead] - along[index] <= reach; ahead += 1) {
      add(points[ahead], along[ahead] - along[index]);
    }
    return sumWeight > 0 ? { ...point, x: sumX / sumWeight, y: sumY / sumWeight } : point;
  });
}

/*
 * Ink is drawn in its own layer whose units are 1/1000 of the page width in
 * both directions. The interaction layer stretches a 1×1 box over the page,
 * which scales x and y differently; iPad Safari draws wide strokes under that
 * stretch with notches at the joins and square-cut ends.
 */
const INK_SCALE = 1000;

function inkPath(points: Point[], aspect: number) {
  return strokePath(
    points.map((point) => ({ ...point, x: point.x * INK_SCALE, y: point.y * INK_SCALE * aspect })),
  );
}

/** Stored widths were tuned for the stretched layer; keep the same look. */
function inkStrokeWidth(width: number, aspect: number) {
  return width * INK_SCALE * Math.sqrt(aspect);
}

/** New text for a box, carrying its bold and coloured parts along. */
function withText(textBox: TextBox, text: string): TextBox {
  return { ...textBox, text, styles: remapRuns(textBox.text, text, textBox.styles) };
}

function RichText({ textBox }: { textBox: TextBox }) {
  return (
    <>
      {richSegments(textBox.text, textBox.styles, textBox.bold).map((segment, index) =>
        segment.bold || segment.color ? (
          <span
            key={index}
            className={segment.bold ? "page-text__bold" : undefined}
            style={segment.color ? { color: segment.color } : undefined}
          >
            {segment.text}
          </span>
        ) : (
          segment.text
        ),
      )}
    </>
  );
}

type SharedTab = { id: string; kind: DocumentKind; name: string };

function readSharedTabs(value: unknown): SharedTab[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (tab): tab is SharedTab =>
      Boolean(tab && typeof tab.id === "string" && typeof tab.name === "string" && typeof tab.kind === "string"),
  );
}

/** How long laser trails stay after the pen lifts, then how long they fade. */
const LASER_HOLD_MS = 1100;
const LASER_FADE_MS = 450;

/**
 * A laser trail drawn like GoodNotes': a soft red glow around a bright core
 * with a white-hot centre. Stacked strokes instead of a blur filter keep it
 * cheap to repaint on every pen sample. Sizes are in ink-layer units, where
 * the page is INK_SCALE wide.
 */
function LaserMark({ points, aspect, mode, fading }: { points: Point[]; aspect: number; mode: LaserMode; fading: boolean }) {
  const className = `laser-mark ${fading ? "laser-mark--fading" : ""}`;
  if (mode === "dot") {
    const last = points.at(-1);
    if (!last) return null;
    const cx = last.x * INK_SCALE;
    const cy = last.y * INK_SCALE * aspect;
    return (
      <g className={className}>
        <circle cx={cx} cy={cy} r={10} className="laser-mark__halo" />
        <circle cx={cx} cy={cy} r={6} className="laser-mark__core" />
        <circle cx={cx} cy={cy} r={2.6} className="laser-mark__centre" />
      </g>
    );
  }
  const d = inkPath(points, aspect);
  return (
    <g className={className}>
      <path d={d} strokeWidth={9} vectorEffect="non-scaling-stroke" className="laser-mark__halo" />
      <path d={d} strokeWidth={4} vectorEffect="non-scaling-stroke" className="laser-mark__core" />
      <path d={d} strokeWidth={1.5} vectorEffect="non-scaling-stroke" className="laser-mark__centre" />
    </g>
  );
}

/** Set by the deploy workflow; "dev" when running locally. */
const BUILD_ID = process.env.NEXT_PUBLIC_BUILD_ID ?? "dev";

/** With `?debug=1`, notes a step in the on-screen connection log. */
function debugLog(...args: unknown[]) {
  if (typeof window === "undefined") return;
  if (!new URLSearchParams(window.location.search).has("debug")) return;
  const line = `${new Date().toISOString().slice(11, 19)} ${args.map(String).join(" ")}`;
  console.info("[tutoring-board]", line);
  window.dispatchEvent(new CustomEvent("tutoring-sync-log", { detail: line }));
}

function getAnnotationSegments(annotation: Annotation) {
  return annotation.segments?.length ? annotation.segments : [annotation.points];
}

function pointInPolygon(point: Point, polygon: Point[]) {
  let inside = false;
  for (let index = 0, previous = polygon.length - 1; index < polygon.length; previous = index++) {
    const currentPoint = polygon[index];
    const previousPoint = polygon[previous];
    const intersects =
      currentPoint.y > point.y !== previousPoint.y > point.y &&
      point.x <
        ((previousPoint.x - currentPoint.x) * (point.y - currentPoint.y)) /
          (previousPoint.y - currentPoint.y || Number.EPSILON) +
          currentPoint.x;
    if (intersects) inside = !inside;
  }
  return inside;
}

function rectIntersectsPolygon(rect: SelectionBounds, polygon: Point[]) {
  const corners = [
    { x: rect.x, y: rect.y },
    { x: rect.x + rect.width, y: rect.y },
    { x: rect.x + rect.width, y: rect.y + rect.height },
    { x: rect.x, y: rect.y + rect.height },
  ];
  return corners.some((corner) => pointInPolygon(corner, polygon)) ||
    polygon.some(
      (point) =>
        point.x >= rect.x &&
        point.x <= rect.x + rect.width &&
        point.y >= rect.y &&
        point.y <= rect.y + rect.height,
    );
}

function Icon({ name }: { name: string }) {
  const common = {
    fill: "none",
    stroke: "currentColor",
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    strokeWidth: 1.7,
    viewBox: "0 0 24 24",
    "aria-hidden": true,
  };

  if (name === "arrow-left") {
    return (
      <svg {...common}>
        <path d="M19 12H5M11 18l-6-6 6-6" />
      </svg>
    );
  }

  if (name === "upload") {
    return (
      <svg {...common}>
        <path d="M12 16V4M7 9l5-5 5 5M5 20h14" />
      </svg>
    );
  }

  if (name === "table") {
    return (
      <svg {...common}>
        <rect x="3.5" y="4" width="17" height="16" rx="1.5" />
        <path d="M3.5 9.5h17M9 4v16m6-16v16" />
      </svg>
    );
  }

  if (name === "share") {
    return (
      <svg {...common}>
        <circle cx="18" cy="5" r="2.5" />
        <circle cx="6" cy="12" r="2.5" />
        <circle cx="18" cy="19" r="2.5" />
        <path d="m8.2 10.8 7.6-4.5M8.2 13.2l7.6 4.5" />
      </svg>
    );
  }

  if (name === "chevron-left") {
    return (
      <svg {...common}>
        <path d="m14.5 17-5-5 5-5" />
      </svg>
    );
  }

  if (name === "chevron-right") {
    return (
      <svg {...common}>
        <path d="m9.5 17 5-5-5-5" />
      </svg>
    );
  }

  if (name === "undo") {
    return (
      <svg {...common}>
        <path d="M9 8 5 12l4 4" />
        <path d="M5 12h8a5 5 0 0 1 5 5v1" />
      </svg>
    );
  }

  if (name === "redo") {
    return (
      <svg {...common}>
        <path d="m15 8 4 4-4 4" />
        <path d="M19 12h-8a5 5 0 0 0-5 5v1" />
      </svg>
    );
  }

  if (name === "pen") {
    return (
      <svg {...common}>
        <path d="m5 19 1.3-4.1L15.8 5.4a2 2 0 0 1 2.8 2.8L9.1 17.7 5 19Z" />
        <path d="m13.5 7.7 2.8 2.8" />
      </svg>
    );
  }

  if (name === "highlighter") {
    return (
      <svg {...common}>
        <path d="m5 15 7.8-7.8a2 2 0 0 1 2.8 0l1.2 1.2a2 2 0 0 1 0 2.8L9 19H5v-4Z" />
        <path d="m13 8 3 3M4 21h16" />
      </svg>
    );
  }

  if (name === "eraser") {
    return (
      <svg {...common}>
        {/* A tilted rubber with a shaded tip and a sleeve band. */}
        <g transform="rotate(-38 12 12)">
          <rect x="3.5" y="8.2" width="17" height="7.6" rx="1.8" />
          <path d="M3.5 10a1.8 1.8 0 0 1 1.8-1.8h4.2v7.6H5.3A1.8 1.8 0 0 1 3.5 14Z" fill="currentColor" fillOpacity=".38" />
          <path d="M9.5 8.2v7.6" />
        </g>
        <path d="M5 21h14" opacity=".45" />
      </svg>
    );
  }

  if (name === "grid") {
    return (
      <svg {...common}>
        <rect x="4" y="4" width="16" height="16" rx="2" />
        <path d="M4 10h16M10 4v16M16 4v16M4 15h16" opacity=".5" />
      </svg>
    );
  }

  if (name === "users") {
    return (
      <svg {...common}>
        <circle cx="9" cy="8" r="3" />
        <path d="M3.5 19a5.5 5.5 0 0 1 11 0M16 11a2.5 2.5 0 1 0 0-5M16 14a4.5 4.5 0 0 1 4.5 5" />
      </svg>
    );
  }

  if (name === "download") {
    return (
      <svg {...common}>
        <path d="M12 4v11M7 11l5 5 5-5M5 20h14" />
      </svg>
    );
  }

  if (name === "x") {
    return (
      <svg {...common}>
        <path d="m6 6 12 12M18 6 6 18" />
      </svg>
    );
  }

  if (name === "sidebar") {
    return (
      <svg {...common}>
        <rect x="4" y="5" width="16" height="14" rx="1.5" />
        <path d="M9 5v14M13 9h4M13 12h4M13 15h2" />
      </svg>
    );
  }

  if (name === "image") {
    return (
      <svg {...common}>
        <rect x="4" y="5" width="16" height="14" rx="2" />
        <circle cx="9" cy="10" r="1.5" />
        <path d="m5 17 4.3-4.2a1 1 0 0 1 1.4 0l2.3 2.2 1.5-1.5a1 1 0 0 1 1.4 0L19 15.6" />
      </svg>
    );
  }

  if (name === "lasso") {
    return (
      <svg {...common}>
        <path d="M18.5 9.5c2.2 2.5 1.4 5.8-1.8 7.4-3.2 1.6-8.4 1.3-11.4-1S2 10.2 4.1 7.3c2.1-2.8 6.5-3.8 9.8-2.1 2.2 1.1 3.1 3 2.5 4.6-.6 1.6-2.8 2.4-4.4 1.5-1.5-.8-1.6-2.7-.4-3.8" />
        <path d="M5 18.5 3.5 21M3.5 21l2.8-.2" />
      </svg>
    );
  }

  if (name === "laser") {
    return (
      <svg {...common}>
        <circle cx="12" cy="12" r="3" />
        <path d="M12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.1 2.1M16.3 16.3l2.1 2.1M18.4 5.6l-2.1 2.1M7.7 16.3l-2.1 2.1" />
      </svg>
    );
  }

  if (name === "text") {
    return (
      <svg {...common}>
        <path d="M5 6h14M12 6v13M8.5 19h7" />
      </svg>
    );
  }

  if (name === "plus") {
    return (
      <svg {...common}>
        <path d="M12 5v14M5 12h14" />
      </svg>
    );
  }

  if (name === "minus") {
    return (
      <svg {...common}>
        <path d="M5 12h14" />
      </svg>
    );
  }

  if (name === "more") {
    return (
      <svg {...common}>
        <circle cx="5" cy="12" r="1" fill="currentColor" />
        <circle cx="12" cy="12" r="1" fill="currentColor" />
        <circle cx="19" cy="12" r="1" fill="currentColor" />
      </svg>
    );
  }

  if (name === "trash") {
    return (
      <svg {...common}>
        <path d="M4 7h16M9.5 7V4.5h5V7M6.5 7l1 13h9l1-13M10 11v5.5M14 11v5.5" />
      </svg>
    );
  }

  if (name === "bookmark") {
    return (
      <svg {...common}>
        <path d="M6 5.5A1.5 1.5 0 0 1 7.5 4h9A1.5 1.5 0 0 1 18 5.5V20l-6-3-6 3V5.5Z" />
      </svg>
    );
  }

  if (name === "pages") {
    return (
      <svg {...common}>
        <rect x="3.5" y="4" width="6" height="7" rx="1" />
        <rect x="3.5" y="13" width="6" height="7" rx="1" />
        <path d="M13 6h7.5M13 9h5M13 15h7.5M13 18h5" />
      </svg>
    );
  }

  if (name === "shapes") {
    return (
      <svg {...common}>
        <rect x="3.5" y="11" width="9" height="9" rx="1" />
        <circle cx="15.5" cy="8.5" r="5" />
      </svg>
    );
  }

  if (name === "refresh") {
    return (
      <svg {...common}>
        <path d="M19 8a7 7 0 0 0-12.3-1.8L5 8" />
        <path d="M5 4.5V8h3.5M5 16a7 7 0 0 0 12.3 1.8L19 16" />
        <path d="M19 19.5V16h-3.5" />
      </svg>
    );
  }

  return null;
}

function QrCode({ value, size = 200 }: { value: string; size?: number }) {
  const qr = qrcode(0, "M");
  qr.addData(value);
  qr.make();
  const count = qr.getModuleCount();
  let path = "";
  for (let row = 0; row < count; row += 1) {
    for (let col = 0; col < count; col += 1) {
      if (qr.isDark(row, col)) path += `M${col + 2} ${row + 2}h1v1h-1z`;
    }
  }
  return (
    <svg
      className="qr-code"
      viewBox={`0 0 ${count + 4} ${count + 4}`}
      width={size}
      height={size}
      shapeRendering="crispEdges"
      role="img"
      aria-label="QR code for the student invite link"
    >
      <rect width={count + 4} height={count + 4} fill="#fff" />
      <path d={path} fill="#111" />
    </svg>
  );
}

function ToolButton({
  active,
  label,
  name,
  onClick,
  disabled = false,
  compact = false,
  shortcut,
}: {
  active: boolean;
  label: string;
  name: string;
  onClick: () => void;
  disabled?: boolean;
  compact?: boolean;
  shortcut?: string;
}) {
  return (
    <button
      className={`board-tool ${compact ? "board-tool--compact" : ""} ${active ? "board-tool--active" : ""}`}
      type="button"
      title={shortcut ? `${label} (${shortcut})` : label}
      aria-keyshortcuts={shortcut}
      aria-label={label}
      aria-pressed={active}
      disabled={disabled}
      onClick={onClick}
    >
      <Icon name={name} />
      <span>{label}</span>
    </button>
  );
}

/**
 * A value that changes many times a second (the stroke being drawn, the other
 * person's cursor). Only the small components that read it redraw, not the
 * whole board.
 */
type Signal<T> = {
  get: () => T;
  set: (next: T) => void;
  subscribe: (listener: () => void) => () => void;
};

function createSignal<T>(initial: T): Signal<T> {
  let current = initial;
  const listeners = new Set<() => void>();
  return {
    get: () => current,
    set: (next) => {
      if (Object.is(next, current)) return;
      current = next;
      listeners.forEach((listener) => listener());
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

function useSignal<T>(signal: Signal<T>) {
  return useSyncExternalStore(signal.subscribe, signal.get, signal.get);
}

function InkPath({ d, color, width, opacity, aspect }: { d: string; color: string; width: number; opacity: number; aspect: number }) {
  return (
    <path
      d={d}
      fill="none"
      stroke={color}
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth={inkStrokeWidth(width, aspect)}
      opacity={opacity}
    />
  );
}

/** One finished stroke; redrawn only when it changes. */
const InkStroke = memo(function InkStroke({ annotation, aspect }: { annotation: Annotation; aspect: number }) {
  return getAnnotationSegments(annotation).map((segment, index) => (
    <InkPath
      key={index}
      d={inkPath(segment, aspect)}
      color={annotation.color}
      width={annotation.width}
      opacity={annotation.opacity}
      aspect={aspect}
    />
  ));
});

const sameItems = <T,>(left: T[], right: T[]) =>
  left === right || (left.length === right.length && left.every((item, index) => item === right[index]));

const PageInk = memo(
  function PageInk({ annotations, aspect }: { annotations: Annotation[]; aspect: number }) {
    return annotations.map((annotation) => (
      <InkStroke key={annotation.id} annotation={annotation} aspect={aspect} />
    ));
  },
  (before, after) => before.aspect === after.aspect && sameItems(before.annotations, after.annotations),
);

type PageLayerProps = { documentId: string; page: number; aspect: number };

/** Strokes the other devices are still drawing. */
const LiveInk = memo(function LiveInk({
  signal,
  ownId,
  laser,
  documentId,
  page,
  aspect,
}: PageLayerProps & { signal: Signal<Annotation[]>; ownId: string; laser: boolean }) {
  return useSignal(signal)
    .filter(
      (stroke) =>
        stroke.documentId === documentId &&
        stroke.page === page &&
        stroke.id !== ownId &&
        (stroke.kind === "laser") === laser,
    )
    .map((stroke) =>
      laser ? (
        <LaserMark
          key={stroke.id}
          points={stroke.points}
          aspect={aspect}
          mode={stroke.laserMode ?? "line"}
          fading={Boolean(stroke.laserFadeUntil)}
        />
      ) : (
        <InkPath
          key={stroke.id}
          d={getAnnotationSegments(stroke).map((segment) => inkPath(segment, aspect)).join(" ")}
          color={stroke.color}
          width={stroke.width}
          opacity={stroke.opacity}
          aspect={aspect}
        />
      ),
    );
});

type DraftInk = { page: number; segments: Point[][] };

/** The stroke or shape being drawn on this device. */
const DraftLayer = memo(function DraftLayer({
  signal,
  page,
  aspect,
  color,
  width,
  opacity,
}: { signal: Signal<DraftInk | null>; page: number; aspect: number; color: string; width: number; opacity: number }) {
  const draft = useSignal(signal);
  if (!draft || draft.page !== page) return null;
  return (
    <InkPath
      d={draft.segments.map((segment) => inkPath(segment, aspect)).join(" ")}
      color={color}
      width={width}
      opacity={opacity}
      aspect={aspect}
    />
  );
});

const DraftLaser = memo(function DraftLaser({ signal, page, aspect }: { signal: Signal<LaserStroke | null>; page: number; aspect: number }) {
  const laser = useSignal(signal);
  if (!laser || laser.page !== page) return null;
  return <LaserMark points={laser.points} aspect={aspect} mode={laser.mode} fading={false} />;
});

const EraserCursor = memo(function EraserCursor({
  signal,
  page,
  aspect,
  size,
}: { signal: Signal<{ page: number; point: Point } | null>; page: number; aspect: number; size: number }) {
  const cursor = useSignal(signal);
  if (cursor?.page !== page) return null;
  return <ellipse className="eraser-cursor" cx={cursor.point.x} cy={cursor.point.y} rx={size * aspect} ry={size} />;
});

type RemotePresence = Record<string, Presence & { at: number }>;
const PRESENCE_TTL_MS = 8000;

const RemoteCursors = memo(function RemoteCursors({ signal, documentId, page }: { signal: Signal<RemotePresence>; documentId: string; page: number }) {
  return Object.entries(useSignal(signal))
    .filter(([, cursor]) => cursor.visible && cursor.documentId === documentId && cursor.page === page)
    .map(([key, cursor]) => (
      <div
        key={key}
        className={`remote-cursor remote-cursor--${cursor.role}`}
        style={{ left: `${cursor.x * 100}%`, top: `${cursor.y * 100}%` }}
        aria-hidden="true"
      >
        <svg viewBox="0 0 16 20">
          <path d="M1 1 L1 16 L5.2 12.2 L8 18.5 L10.6 17.3 L7.9 11.2 L13.5 11.2 Z" />
        </svg>
        <span>{cursor.role === "tutor" ? "Tutor" : "Student"}</span>
      </div>
    ));
});

/** Who is here and who is typing: the part of presence the whole board shows. */
type PresenceSummary = { student: boolean; tutor: boolean; main: boolean; second: boolean; typing: [string, Role][] };
const NOBODY: PresenceSummary = { student: false, tutor: false, main: false, second: false, typing: [] };

function summarisePresence(entries: RemotePresence): PresenceSummary {
  const here = Object.values(entries);
  const tutors = here.filter((presence) => presence.role === "tutor");
  return {
    student: here.some((presence) => presence.role === "student"),
    tutor: tutors.length > 0,
    main: tutors.some((presence) => (presence.device ?? "main") === "main"),
    second: tutors.some((presence) => presence.device === "second"),
    typing: here
      .filter((presence) => presence.editingTextId)
      .map((presence): [string, Role] => [presence.editingTextId as string, presence.role])
      .sort(([left], [right]) => left.localeCompare(right)),
  };
}

/**
 * Positions at single precision: far finer than a pixel, and a third smaller
 * to send.
 */
const compactPoints = (points: Point[]): Point[] =>
  points.map((point) => ({ x: Math.fround(point.x), y: Math.fround(point.y) }));

/** How long until a stroke in progress, this many points long, may be sent again. */
function liveDelay(sentAt: number, size: number) {
  return sentAt + Math.max(45, Math.min(400, size * 0.3)) - Date.now();
}

/** Pages drawn either side of the one in view; the rest are only outlines. */
const PAGES_AROUND = 3;

export default function TutoringBoard() {
  const [role, setRole] = useState<Role>("tutor");
  const [rolePreviewActive, setRolePreviewActive] = useState(false);
  const [activeTool, setActiveTool] = useState<Tool>("pen");
  const [annotations, setAnnotations] = useState<Annotation[]>([]);
  const [images, setImages] = useState<PageImage[]>([]);
  const [textBoxes, setTextBoxes] = useState<TextBox[]>([]);
  const [historySize, setHistorySize] = useState({ undo: 0, redo: 0 });
  const [sessionCode, setSessionCode] = useState("------");
  const [notice, setNotice] = useState("");
  // A newer deploy exists than the one this page was loaded from.
  const [storageWarning, setStorageWarning] = useState("");
  const [updateAvailable, setUpdateAvailable] = useState<string | null>(null);
  // `?debug=1`: an on-screen connection log, for devices without a console.
  const [debugLines, setDebugLines] = useState<string[]>([]);
  const [debugOpen, setDebugOpen] = useState(true);
  const [debugEnabled, setDebugEnabled] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(
      () => setDebugEnabled(new URLSearchParams(window.location.search).has("debug")),
      0,
    );
    const handle = (event: Event) => {
      const line = (event as CustomEvent<string>).detail;
      setDebugLines((lines) => [...lines.slice(-59), line]);
    };
    window.addEventListener("tutoring-sync-log", handle);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("tutoring-sync-log", handle);
    };
  }, []);
  const [connectionStatus, setConnectionStatus] =
    useState<ConnectionStatus>("starting");
  const [peerCount, setPeerCount] = useState(0);
  const [peerTransport, setPeerTransport] = useState<PeerTransport>("none");
  const [pdfFile, setPdfFile] = useState<File | null>(null);
  const [pageNumber, setPageNumber] = useState(1);
  const [pageCount, setPageCount] = useState(1);
  const [paperSize, setPaperSize] = useState(DEFAULT_PAPER);
  const [pdfLoading, setPdfLoading] = useState(false);
  const [pdfError, setPdfError] = useState("");
  const [pdfPagePreviews, setPdfPagePreviews] = useState<RenderedPdfPage[]>([]);
  const [boardHydrated, setBoardHydrated] = useState(false);
  const [draftSignal] = useState(() => createSignal<DraftInk | null>(null));
  const [draftLaserSignal] = useState(() => createSignal<LaserStroke | null>(null));
  const [eraserSignal] = useState(() => createSignal<{ page: number; point: Point } | null>(null));
  const setActiveLaser = draftLaserSignal.set;
  const setEraserCursor = eraserSignal.set;
  const [activeStrokeId, setActiveStrokeId] = useState("");
  const [liveSignal] = useState(() => createSignal<Annotation[]>([]));
  const [detailsVisible, setDetailsVisible] = useState(true);
  const [referenceOpen, setReferenceOpen] = useState(false);
  const [studentViewMode, setStudentViewMode] =
    useState<StudentViewMode>("follow");
  const [studentCanEdit, setStudentCanEdit] = useState(true);
  // Until someone picks a colour, each person gets their own default ink so
  // their working is easy to tell apart.
  const [inkChoice, setInkColor] = useState<string | null>(null);
  const inkColor = inkChoice ?? (role === "student" ? STUDENT_INK : TUTOR_INK);
  const [inkWidth, setInkWidth] = useState(0.0015);
  const [highlighterWidth, setHighlighterWidth] = useState(0.018);
  const [eraserMode, setEraserMode] = useState<EraserMode>("stroke");
  const [eraserSize, setEraserSize] = useState(0.024);
  const [laserMode, setLaserMode] = useState<LaserMode>("line");
  const [textFontSize, setTextFontSize] = useState(0.026);
  const [lineSpacing, setLineSpacing] = useState(LINE_SPACING);
  /** What is being typed into the line spacing field, until it is left. */
  const [lineSpacingDraft, setLineSpacingDraft] = useState<string | null>(null);
  const [editingTextId, setEditingTextId] = useState<string | null>(null);
  const [zoom, setZoom] = useState(1);
  // Slides: how many animation clicks of the current slide have played.
  const [slideStep, setSlideStep] = useState(0);
  const [incomingIsSlides, setIncomingIsSlides] = useState(false);
  const slideStepRef = useRef(0);
  const followLockedRef = useRef(false);
  const [toolMenuOpen, setToolMenuOpen] = useState(false);
  const toolMenuRef = useRef<HTMLDivElement>(null);
  // Student follow view: the tutor's visible area, plus the student's own
  // extra zoom and drag on top of it (in page pixels at FOLLOW_PAGE_WIDTH).
  const [followView, setFollowView] = useState<FollowView | null>(null);
  const [followZoom, setFollowZoom] = useState(1);
  const [followPan, setFollowPan] = useState({ x: 0, y: 0 });
  const [stageSize, setStageSize] = useState({ width: 0, height: 0 });
  // Student: a PDF the tutor has open that has not arrived here yet.
  const [awaitingPdf, setAwaitingPdf] = useState(false);
  const [incomingProgress, setIncomingProgress] = useState<number | null>(null);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [lassoPoints, setLassoPoints] = useState<Point[]>([]);
  const [openDocuments, setOpenDocuments] = useState<OpenDocument[]>([
    SAMPLE_DOCUMENT,
  ]);
  const [activeDocumentId, setActiveDocumentId] = useState("sample");
  const [documentKind, setDocumentKind] = useState<DocumentKind>("sample");
  const [documentName, setDocumentName] = useState("Sample tutoring worksheet");
  const [joinCode, setJoinCode] = useState("");
  const [joinPromptVisible, setJoinPromptVisible] = useState(false);
  const [closeDocumentId, setCloseDocumentId] = useState<string | null>(null);
  const [exportDocumentId, setExportDocumentId] = useState<string | null>(null);
  const [exportName, setExportName] = useState("");
  const [exportCloseAfterSave, setExportCloseAfterSave] = useState(false);
  const [exportFrom, setExportFrom] = useState("1");
  const [exportTo, setExportTo] = useState("");
  const [deletePageOpen, setDeletePageOpen] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [syncGeneration, setSyncGeneration] = useState(0);
  const [presenceSignal] = useState(() => createSignal<RemotePresence>({}));
  const [present, setPresent] = useState<PresenceSummary>(NOBODY);
  const [inviteOpen, setInviteOpen] = useState(false);
  const [inviteTarget, setInviteTarget] = useState<"student" | "device">("student");
  /** Opened from the "another tutor device" link: joins the room's board instead of restoring one. */
  const [secondDevice, setSecondDevice] = useState(false);
  const secondDeviceRef = useRef(false);
  /** Which tutor device the student follows, and whether both tutor devices mirror each other. */
  const [followDevice, setFollowDevice] = useState<"main" | "second">("main");
  const [mirrorTutors, setMirrorTutors] = useState(false);
  const [secondDeviceJoined, setSecondDeviceJoined] = useState(false);
  const applyMirrorViewRef = useRef<(view: FollowView, zoom: number) => void>(() => undefined);
  /** Identifies this browser among the tutor's devices, to know which one leads the student's view. */
  const deviceIdRef = useRef("");
  /** Tabs this device closed, so the other tutor device's list does not bring them back. */
  const closedDocumentIdsRef = useRef(new Set<string>());
  /** The tab ids in the shared list when last read; null until it has been read once. */
  const remoteTabIdsRef = useRef<Set<string> | null>(null);
  const claimStudentViewRef = useRef<() => void>(() => undefined);
  const activateDocumentRef = useRef<((documentId: string, quiet?: boolean, fromRemote?: boolean) => void) | null>(null);
  const [penDetected, setPenDetected] = useState(false);
  const [thumbnailsVisible, setThumbnailsVisible] = useState(true);
  const [scribbleEraseEnabled, setScribbleEraseEnabled] = useState(true);
  const [smoothingEnabled, setSmoothingEnabled] = useState(true);
  const [shapeKind, setShapeKind] = useState<ShapeKind>("arrow");
  const [paperMeta, setPaperMeta] = useState<Record<string, PaperMeta>>({});
  const [students, setStudents] = useState<SavedStudent[]>([]);
  const [newStudentName, setNewStudentName] = useState("");
  const [lessonsOpen, setLessonsOpen] = useState(false);
  const [lessons, setLessons] = useState<LessonRecord[]>([]);
  const [confirmDeleteLessonId, setConfirmDeleteLessonId] = useState<string | null>(null);

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const textEditorRef = useRef<HTMLTextAreaElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const pageElementsRef = useRef(new Map<number, HTMLElement>());
  const annotationsRef = useRef<Annotation[]>([]);
  const imagesRef = useRef<PageImage[]>([]);
  const textBoxesRef = useRef<TextBox[]>([]);
  const activePointerPageRef = useRef(1);
  /** The two fingers of a pinch or two-finger scroll, and where they last were. */
  const panTouchRef = useRef<{ ids: [number, number]; x: number; y: number; distance: number } | null>(null);
  /** The spot on the page the two fingers took hold of; it stays under them. */
  const pinchHoldRef = useRef<{ page: number; fx: number; fy: number; zooming: boolean; distance: number; zoom: number } | null>(null);
  const touchGestureRef = useRef(false);
  // True while the Apple Pencil is down, so a palm cannot start a pinch.
  const penDownRef = useRef(false);
  const activeLaserRef = useRef<LaserStroke | null>(null);
  const laserTimeoutRef = useRef<number | null>(null);
  /** Finished laser trails still on screen, waiting to fade together. */
  const heldLaserRef = useRef<Annotation[]>([]);
  const zoomRef = useRef(1);
  const zoomAnchorRef = useRef<{ page: number; fx: number; fy: number; ax: number; ay: number } | null>(null);
  const viewportSyncFrameRef = useRef<number | null>(null);
  // Where the tutor last was in each open document, so switching tabs resumes there.
  const documentPlacesRef = useRef(new Map<string, DocumentPlace>());
  const followViewRef = useRef<FollowView | null>(null);
  const followInputsRef = useRef<{
    view: Pick<FollowView, "x" | "y" | "w" | "h">;
    aspect: number;
    zoom: number;
    layout: FollowLayout | null;
  } | null>(null);
  const pendingPlaceRef = useRef<{ documentId: string; place: DocumentPlace } | null>(null);
  const pagePreviewCacheRef = useRef(new Map<string, RenderedPdfPage[]>());
  const pagesRenderVersionRef = useRef(0);
  const currentStrokeRef = useRef<Point[]>([]);
  const renderTaskRef = useRef<{ cancel: () => void } | null>(null);
  const renderVersionRef = useRef(0);
  const pdfDocumentRef = useRef<PdfDocument | null>(null);
  const pdfFileRef = useRef<File | null>(null);
  const pageCountRef = useRef(1);
  const syncContextRef = useRef<SyncContext | null>(null);
  const pendingPdfRef = useRef<File | null>(null);
  const pendingPdfIdRef = useRef<string | null>(null);
  const pendingBlankDocumentRef = useRef<string | null>(null);
  const receivedPdfRef = useRef("");
  // Student: the PDF the tutor has shared and we are fetching.
  const incomingPdfRef = useRef<{ documentId: string; name: string; size: number } | null>(null);
  const openDocumentsRef = useRef<OpenDocument[]>([SAMPLE_DOCUMENT]);
  const activeDocumentIdRef = useRef("sample");
  const roleRef = useRef<Role>("tutor");
  const studentViewModeRef = useRef<StudentViewMode>("follow");
  const studentCanEditRef = useRef(true);
  const liveStrokeIdRef = useRef("");
  // The tutor restores the last board from local storage, then copies it into
  // the shared document once. Until then, an empty shared map must not wipe it.
  const sharedSeededRef = useRef(false);
  const readBoardRef = useRef<() => void>(() => undefined);
  const gestureSnapshotRef = useRef<BoardSnapshot | null>(null);
  const straightStrokeRef = useRef(false);
  const strokeStartedAtRef = useRef(0);
  // Screen pixel size (in page widths) and page aspect for the stroke being drawn.
  const strokeScaleRef = useRef({ pixel: 0, aspect: 1 });
  const paperMetaRef = useRef<Record<string, PaperMeta>>({});
  const savedFilesRef = useRef(new Set<string>());
  const hydratedSignatureRef = useRef<string | null>(null);
  const pendingLessonRef = useRef<LessonRecord | null>(null);
  const applyWorkspaceRef = useRef<((data: WorkspaceData, publish: boolean) => Promise<void>) | null>(null);
  const shapeRef = useRef<{ start: Point; page: number; segments: Point[][]; aspect: number } | null>(null);
  const lastPresenceRef = useRef<Presence | null>(null);
  const lastSummonRef = useRef<number | null>(null);
  const presenceTimerRef = useRef<number | null>(null);
  const shortcutActionsRef = useRef<{
    undo: () => void;
    redo: () => void;
    clearSelection: () => void;
  } | null>(null);
  const editingAtPointerDownRef = useRef(false);
  const textEditSessionRef = useRef<{
    id: string;
    originalText: string;
    created: boolean;
  } | null>(null);

  /** Saved files that would not load this time; kept in the saved board. */
  const missingDocumentsRef = useRef<StoredDocument[]>([]);
  /** The stored board could not be read: saving now would destroy it. */
  const saveBlockedRef = useRef(false);
  const savedItemsRef = useRef<{ room: string; items: number } | null>(null);
  const unsavedSinceRef = useRef<number | null>(null);
  const saveNowRef = useRef<() => Promise<void>>(async () => undefined);
  const peerCountRef = useRef(0);
  const liveQueueRef = useRef<{ stroke: Annotation | null; timer: number | null; sentAt: number }>({
    stroke: null,
    timer: null,
    sentAt: 0,
  });
  const undoManagerRef = useRef<Y.UndoManager | null>(null);
  const clearHistory = useCallback(() => {
    undoManagerRef.current?.clear();
    setHistorySize({ undo: 0, redo: 0 });
  }, []);
  const updateAvailableRef = useRef<string | null>(null);
  useEffect(() => {
    updateAvailableRef.current = updateAvailable;
  }, [updateAvailable]);
  const checkForUpdateRef = useRef<() => void>(() => undefined);
  useEffect(() => {
    if (BUILD_ID === "dev") return;
    const loadedAt = Date.now();
    let reloading = false;
    const reload = (build: string) => {
      if (reloading) return;
      // Already reloaded once for this version and still old (a stale server
      // cache): leave it to the banner rather than reloading in a loop.
      const key = "tutoring-reloaded-for";
      if (window.sessionStorage.getItem(key) === build) return;
      window.sessionStorage.setItem(key, build);
      reloading = true;
      void saveNowRef.current().finally(() => {
        // A changed address skips the browser's cached copy of the page.
        const url = new URL(window.location.href);
        url.searchParams.set("v", build.slice(0, 7));
        window.location.replace(url.toString());
      });
    };
    // Never in the middle of a stroke or while typing.
    const busy = () => currentStrokeRef.current.length > 0 || textEditSessionRef.current !== null;
    let waitTimer: number | null = null;
    const act = (build: string) => {
      setUpdateAvailable(build);
      // Just opened (an old cached copy) or not being looked at: reload now.
      // A student's board comes straight back from the tutor, so they reload
      // as soon as they pause; the tutor gets the banner instead.
      // Never under a tutor with someone connected: that is a lesson.
      const inLesson = roleRef.current === "tutor" && peerCountRef.current > 0;
      const quiet =
        !inLesson && (Date.now() - loadedAt < 30_000 || document.visibilityState === "hidden");
      if (quiet || roleRef.current === "student") {
        if (!busy()) {
          reload(build);
          return;
        }
        if (waitTimer === null) {
          waitTimer = window.setInterval(() => {
            if (!busy()) reload(build);
          }, 1000);
        }
      }
    };
    const check = () => {
      void fetch(`/tutoring/version.json?t=${Date.now()}`, { cache: "no-store" })
        .then((response) => (response.ok ? response.json() : null))
        .then((data: { build?: string } | null) => {
          if (data?.build && data.build !== BUILD_ID) act(data.build);
        })
        .catch(() => undefined);
    };
    checkForUpdateRef.current = check;
    check();
    const onVisible = () => {
      if (document.visibilityState === "visible") check();
      else if (updateAvailableRef.current) act(updateAvailableRef.current);
    };
    document.addEventListener("visibilitychange", onVisible);
    const timer = window.setInterval(check, 60 * 1000);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      window.clearInterval(timer);
      if (waitTimer !== null) window.clearInterval(waitTimer);
    };
  }, []);

  const textDragRef = useRef<{
    id: string;
    pointerId: number;
    mode: "move" | "resize";
    startX: number;
    startY: number;
    pageWidth: number;
    pageHeight: number;
    initial: TextBox;
    moved: boolean;
  } | null>(null);
  const eraserGestureHasHistoryRef = useRef(false);
  const selectionDragRef = useRef<{
    mode: "move" | "lasso";
    page: number;
    start: Point;
    current: Point;
    annotations: Annotation[];
    images: PageImage[];
    textBoxes: TextBox[];
    moved: boolean;
    lassoPoints: Point[];
  } | null>(null);
  const resizeRef = useRef<{
    start: Point;
    current: Point;
    bounds: SelectionBounds;
    annotations: Annotation[];
    images: PageImage[];
    textBoxes: TextBox[];
  } | null>(null);

  const canEdit = role === "tutor" || studentCanEdit;
  const activePaper: PaperMeta = paperMeta[activeDocumentId] ?? { style: "plain", pages: 1 };
  const effectivePageCount = documentKind === "blank" ? activePaper.pages : pageCount;
  // Deleted pages are only left out, so the ink on every other page keeps its
  // place and they can be brought back. People see the pages renumbered.
  const removedPages = activePaper.removed ?? [];
  const removedKey = removedPages.join(",");
  const pageLabel = (page: number) => page - removedPages.filter((removed) => removed < page).length;
  const shownPageCount = Math.max(1, effectivePageCount - removedPages.length);
  const visibleTool = canEdit ? activeTool : "select";
  const textOptionsHasSelection =
    editingTextId !== null ||
    textBoxes.some((textBox) => selectedIds.includes(textBox.id));
  const textOptionsVisible =
    canEdit && (visibleTool === "text" || textOptionsHasSelection);

  useEffect(() => {
    roleRef.current = role;
    studentViewModeRef.current = studentViewMode;
    studentCanEditRef.current = studentCanEdit;
    activeDocumentIdRef.current = activeDocumentId;
  }, [activeDocumentId, role, studentCanEdit, studentViewMode]);

  useEffect(() => {
    annotationsRef.current = annotations;
    imagesRef.current = images;
    textBoxesRef.current = textBoxes;
  }, [annotations, images, textBoxes]);

  useEffect(() => {
    if (!editingTextId) return;
    const frame = window.requestAnimationFrame(() => {
      const editor = textEditorRef.current;
      if (!editor) return;
      editor.focus();
      editor.setSelectionRange(editor.value.length, editor.value.length);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [editingTextId]);

  useEffect(() => {
    const previous = lastPresenceRef.current;
    if ((previous?.editingTextId ?? null) === editingTextId) return;
    lastPresenceRef.current = {
      role: roleRef.current,
      documentId: activeDocumentIdRef.current,
      page: previous?.page ?? 1,
      x: previous?.x ?? 0,
      y: previous?.y ?? 0,
      visible: previous?.visible ?? false,
      editingTextId,
    };
    syncContextRef.current?.provider.sendPresence(lastPresenceRef.current);
  }, [editingTextId]);

  useEffect(() => {
    if (documentKind === "blank") pageCountRef.current = activePaper.pages;
  }, [activePaper.pages, documentKind]);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(""), 4500);
    return () => window.clearTimeout(timer);
  }, [notice]);

  // Redraw the board only when who is here, or who is typing, changes.
  useEffect(() => {
    let shown = JSON.stringify(NOBODY);
    const update = () => {
      const next = summarisePresence(presenceSignal.get());
      const text = JSON.stringify(next);
      if (text === shown) return;
      shown = text;
      setPresent(next);
    };
    const unsubscribe = presenceSignal.subscribe(update);
    const timer = window.setInterval(() => {
      const entries = Object.entries(presenceSignal.get());
      const fresh = entries.filter(([, presence]) => Date.now() - presence.at < PRESENCE_TTL_MS);
      if (fresh.length !== entries.length) presenceSignal.set(Object.fromEntries(fresh));
    }, 1000);
    return () => {
      unsubscribe();
      window.clearInterval(timer);
    };
  }, [presenceSignal]);

  // Text boxes grow with their content. Measure the rendered height so hit
  // testing, selection outlines and PDF export cover every line. Only the
  // person typing writes the new height to the shared board.
  useLayoutEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const measured: TextBox[] = [];
    stage.querySelectorAll<HTMLElement>("[data-text-id]").forEach((element) => {
      const pageElement = element.closest(".paper-page");
      if (!(pageElement instanceof HTMLElement) || pageElement.offsetHeight === 0) return;
      const textBox = textBoxesRef.current.find(
        (candidate) => candidate.id === element.dataset.textId,
      );
      if (!textBox) return;
      const height = element.offsetHeight / pageElement.offsetHeight;
      if (Math.abs(height - textBox.height) > 0.002) measured.push({ ...textBox, height });
    });
    if (measured.length === 0) return;
    const byId = new Map(measured.map((textBox) => [textBox.id, textBox]));
    const next = textBoxesRef.current.map((textBox) => byId.get(textBox.id) ?? textBox);
    textBoxesRef.current = next;
    setTextBoxes(next);
    const editing = editingTextId ? byId.get(editingTextId) : undefined;
    if (editing) syncContextRef.current?.textBoxes.set(editing.id, editing);
  }, [activeDocumentId, editingTextId, pageNumber, pdfPagePreviews.length, textBoxes]);

  useEffect(() => {
    zoomRef.current = zoom;
  }, [zoom]);

  // A text box drag whose release the handle missed ends on any release.
  useEffect(() => {
    const end = (event: globalThis.PointerEvent) => {
      if (textDragRef.current?.pointerId === event.pointerId) textDragRef.current = null;
    };
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", end);
    return () => {
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointercancel", end);
    };
  }, []);

  // Changing tool redraws the board, and an iPad that is kept waiting starts
  // to scroll with whatever touches it next. For a moment after a tap on the
  // bars the page cannot be scrolled by touch at all, so the pen always writes.
  useEffect(() => {
    let timer: number | null = null;
    const onDown = (event: globalThis.PointerEvent) => {
      const stage = stageRef.current;
      if (!stage || !(event.target instanceof Element)) return;
      const onBar = Boolean(event.target.closest(".board-bar"));
      const stillWriting = timer !== null && event.pointerType === "pen" && stage.contains(event.target);
      if (!onBar && !stillWriting) return;
      stage.classList.add("canvas-stage--tool-ready");
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = null;
        stageRef.current?.classList.remove("canvas-stage--tool-ready");
      }, 1500);
    };
    window.addEventListener("pointerdown", onDown, true);
    return () => {
      window.removeEventListener("pointerdown", onDown, true);
      if (timer !== null) window.clearTimeout(timer);
    };
  }, []);

  // Close the tool settings menu on a tap elsewhere or a tool change.
  useEffect(() => {
    if (!toolMenuOpen) return;
    const close = (event: globalThis.PointerEvent) => {
      if (!toolMenuRef.current?.contains(event.target as Node)) setToolMenuOpen(false);
    };
    window.addEventListener("pointerdown", close);
    return () => window.removeEventListener("pointerdown", close);
  }, [toolMenuOpen]);

  // After a zoom, scroll so the point that was under the fingers or cursor
  // (or the middle of the screen) is still there, on the same page.
  useLayoutEffect(() => {
    const anchor = zoomAnchorRef.current;
    const stage = stageRef.current;
    if (!anchor || !stage) return;
    zoomAnchorRef.current = null;
    const element = pageElementsRef.current.get(anchor.page);
    if (!element) return;
    const rect = element.getBoundingClientRect();
    stage.scrollLeft += rect.left + anchor.fx * rect.width - anchor.ax;
    stage.scrollTop += rect.top + anchor.fy * rect.height - anchor.ay;
  }, [removedKey, stageSize.width, zoom]);

  useEffect(() => {
    if (
      role !== "tutor" ||
      window.localStorage.getItem(SAMPLE_DISMISSED_KEY) !== "true"
    ) {
      return;
    }

    const nextDocuments = openDocumentsRef.current.filter(
      (document) => document.id !== SAMPLE_DOCUMENT.id,
    );
    if (nextDocuments.length === 0) {
      nextDocuments.push({
        id: createDocumentId(),
        kind: "blank",
        name: "Untitled notes",
        pageCount: 1,
      });
    }
    openDocumentsRef.current = nextDocuments;
    setOpenDocuments(nextDocuments);

    if (activeDocumentIdRef.current === SAMPLE_DOCUMENT.id) {
      const fallback = nextDocuments[0];
      activeDocumentIdRef.current = fallback.id;
      setActiveDocumentId(fallback.id);
      setDocumentKind(fallback.kind);
      setDocumentName(fallback.name);
      setPageNumber(1);
      setPageCount(fallback.pageCount);
      pageCountRef.current = fallback.pageCount;
      setPaperSize(DEFAULT_PAPER);
      pendingBlankDocumentRef.current =
        fallback.kind === "blank" ? fallback.id : null;
    }
  }, [role]);

  const renderPdfPage = useCallback(
    async (document: PdfDocument, nextPage: number) => {
      const canvas = canvasRef.current;
      if (!canvas) return;

      const renderVersion = renderVersionRef.current + 1;
      renderVersionRef.current = renderVersion;
      renderTaskRef.current?.cancel();

      const page = await document.getPage(nextPage);
      if (renderVersion !== renderVersionRef.current) return;

      const viewport = page.getViewport({ scale: 2 });
      const context = canvas.getContext("2d");
      if (!context) return;

      canvas.width = viewport.width;
      canvas.height = viewport.height;
      setPaperSize({ width: viewport.width, height: viewport.height });

      const task = page.render({ canvasContext: context, viewport });
      renderTaskRef.current = task;

      try {
        await task.promise;
      } catch (error) {
        if (
          error instanceof Error &&
          error.name !== "RenderingCancelledException"
        ) {
          setPdfError("That page could not be rendered.");
        }
      }
    },
    [],
  );

  const renderPdfPages = useCallback(async (pdfDocument: PdfDocument, documentId?: string) => {
    const version = pagesRenderVersionRef.current + 1;
    pagesRenderVersionRef.current = version;
    // Pages already drawn for this document come back instantly.
    const cached = documentId ? pagePreviewCacheRef.current.get(documentId) : undefined;
    if (cached && cached.length === pdfDocument.numPages) {
      setPdfPagePreviews(cached);
      return;
    }
    const previews: RenderedPdfPage[] = [];
    for (let pageNumber = 1; pageNumber <= pdfDocument.numPages; pageNumber += 1) {
      const page = await pdfDocument.getPage(pageNumber);
      if (version !== pagesRenderVersionRef.current) return;
      // Keep a stable CSS viewport, then oversample the backing canvas for
      // Retina displays. JPEG previews smear the thin rules and small text
      // common in exam PDFs, so retain the rendered page losslessly as PNG.
      const viewport = page.getViewport({ scale: 2 });
      const outputScale = Math.min(
        window.devicePixelRatio || 1,
        2,
        4096 / Math.max(viewport.width, viewport.height),
        Math.sqrt(12_000_000 / (viewport.width * viewport.height)),
      );
      const canvas = window.document.createElement("canvas");
      canvas.width = Math.max(1, Math.ceil(viewport.width * outputScale));
      canvas.height = Math.max(1, Math.ceil(viewport.height * outputScale));
      const context = canvas.getContext("2d");
      if (!context) continue;
      const task = page.render({
        canvasContext: context,
        viewport,
        transform:
          outputScale === 1
            ? undefined
            : [outputScale, 0, 0, outputScale, 0, 0],
      });
      await task.promise;
      // Files in memory rather than long text addresses, and a small copy for
      // the page list: every thumbnail used to decode the full-size page.
      const small = window.document.createElement("canvas");
      small.width = 240;
      small.height = Math.max(1, Math.round((240 * canvas.height) / canvas.width));
      const smallContext = small.getContext("2d");
      if (smallContext) {
        smallContext.imageSmoothingQuality = "high";
        smallContext.drawImage(canvas, 0, 0, small.width, small.height);
      }
      const thumb = small.toDataURL("image/jpeg", 0.8);
      const file = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
      const src = file ? URL.createObjectURL(file) : canvas.toDataURL("image/png");
      canvas.width = 0;
      canvas.height = 0;
      if (version !== pagesRenderVersionRef.current) return;
      previews.push({
        page: pageNumber,
        src,
        thumb,
        width: viewport.width,
        height: viewport.height,
      });
      // Show pages as they are ready rather than waiting for the whole file.
      if (pageNumber === 1 || pageNumber % 4 === 0) setPdfPagePreviews([...previews]);
    }
    if (documentId) pagePreviewCacheRef.current.set(documentId, previews);
    setPdfPagePreviews(previews);
  }, []);

  const registerOpenDocument = useCallback(
    (file: File, document: PdfDocument, nextPageCount: number, idHint?: string) => {
      const existing = openDocumentsRef.current.find(
        (item) =>
          (idHint && item.id === idHint) ||
          (item.file?.name === file.name && item.file.size === file.size),
      );
      const nextDocument: OpenDocument = {
        id: existing?.id ?? idHint ?? createDocumentId(),
        kind: "pdf",
        name: file.name,
        file,
        document,
        pageCount: nextPageCount,
      };
      const next = existing
        ? openDocumentsRef.current.map((item) =>
            item.id === existing.id ? nextDocument : item,
          )
        : [...openDocumentsRef.current, nextDocument];
      openDocumentsRef.current = next;
      setOpenDocuments(next);
      return nextDocument.id;
    },
    [],
  );

  const publishPdf = useCallback(async (file: File, documentId: string) => {
    pendingPdfRef.current = file;
    pendingPdfIdRef.current = documentId;
    const context = syncContextRef.current;
    if (!context) return;

    debugLog("sharing PDF", file.name, file.size, "B as", documentId.slice(-8));
    // Only the name and size go into the shared board; the student fetches
    // the file itself as a separate, resumable transfer.
    context.doc.transact(() => {
      context.pdfChunks.clear();
      context.pdfMeta.clear();
      context.pdfMeta.set("name", file.name);
      context.pdfMeta.set("documentId", documentId);
      context.pdfMeta.set("size", file.size);
      context.pdfMeta.set("version", Date.now());
    });
  }, []);

  /** A newly opened document starts at its first page, not where the last one was scrolled to. */
  const startAtTop = useCallback((documentId: string) => {
    pendingPlaceRef.current = { documentId, place: { page: 1, offset: 0 } };
    zoomAnchorRef.current = null;
    if (stageRef.current) stageRef.current.scrollTop = 0;
  }, []);

  const loadPdfFile = useCallback(
    async (file: File, shareWithPeer: boolean, documentIdHint?: string) => {
      setPdfLoading(true);
      setPdfError("");

      try {
        // The legacy build: pdf.js 6's standard build calls features only
        // the newest browsers have (Math.sumPrecise, Uint8Array.fromBase64),
        // so it could not open any PDF on iPad Safari 18.
        const pdfjs = (await import("pdfjs-dist/legacy/build/pdf.mjs")) as unknown as typeof import("pdfjs-dist/build/pdf.mjs");
        pdfjs.GlobalWorkerOptions.workerSrc = new URL(
          "pdfjs-dist/legacy/build/pdf.worker.mjs",
          import.meta.url,
        ).toString();
        debugLog("opening PDF", file.name, file.size, "B");
        const data = await file.arrayBuffer();
        const loadingTask = pdfjs.getDocument({ data });
        const document = await loadingTask.promise;
        const documentId = registerOpenDocument(
          file,
          document,
          document.numPages,
          documentIdHint,
        );

        const sharedPage = Number(syncContextRef.current?.session.get("page"));
        const initialPage =
          !shareWithPeer &&
          Number.isInteger(sharedPage) &&
          sharedPage >= 1 &&
          sharedPage <= document.numPages
            ? sharedPage
            : 1;

        pdfDocumentRef.current = document;
        pdfFileRef.current = file;
        setPdfFile(file);
        setDocumentKind("pdf");
        setDocumentName(file.name);
        setActiveDocumentId(documentId);
        if (shareWithPeer && pendingPlaceRef.current?.documentId !== documentId) startAtTop(documentId);
        setPdfPagePreviews([]);
        pendingBlankDocumentRef.current = null;
        pageCountRef.current = document.numPages;
        setPageCount(document.numPages);
        setPageNumber(initialPage);
        setSelectedIds([]);
        clearHistory();
        void renderPdfPage(document, initialPage);
        void renderPdfPages(document, documentId);
        setAwaitingPdf(false);
        setNotice(`${file.name} is ready on this board.`);

        if (shareWithPeer) {
          claimStudentViewRef.current();
          const context = syncContextRef.current;
          if (context) {
            context.session.set("documentId", documentId);
            context.session.set("documentKind", "pdf");
            context.session.set("page", 1);
          }
          void publishPdf(file, documentId);
        }
      } catch (error) {
        debugLog("could not open PDF:", error instanceof Error ? `${error.name}: ${error.message}` : error);
        setPdfError("This PDF could not be opened. Try another file.");
      } finally {
        setPdfLoading(false);
      }
    },
    [clearHistory, publishPdf, registerOpenDocument, renderPdfPage, renderPdfPages, startAtTop],
  );

  /** Put an already-read deck on the board at `page`, with `step` clicks played. */
  const showSlidesDocument = useCallback((document: OpenDocument, page: number, step: number) => {
    const deck = document.deck;
    if (!deck) return;
    pdfDocumentRef.current = null;
    pdfFileRef.current = document.file ?? null;
    setPdfFile(document.file ?? null);
    pendingBlankDocumentRef.current = null;
    setDocumentKind("slides");
    setDocumentName(document.name);
    setActiveDocumentId(document.id);
    pageCountRef.current = deck.slides.length;
    setPageCount(deck.slides.length);
    const previews = deck.slides.map((_, index) => ({
      page: index + 1,
      src: "",
      width: deck.width / 12700,
      height: deck.height / 12700,
    }));
    setPdfPagePreviews(previews);
    setPaperSize({ width: previews[0].width, height: previews[0].height });
    setPageNumber(Math.min(deck.slides.length, Math.max(1, page)));
    slideStepRef.current = step;
    setSlideStep(step);
    zoomRef.current = 1;
    setZoom(1);
    setSelectedIds([]);
    clearHistory();
  }, [clearHistory]);

  const loadSlidesFile = useCallback(
    async (file: File, shareWithPeer: boolean, documentIdHint?: string) => {
      setPdfLoading(true);
      setPdfError("");
      try {
        debugLog("opening slides", file.name, file.size, "B");
        const deck = await readPowerPoint(file);
        const existing = openDocumentsRef.current.find(
          (item) =>
            (documentIdHint && item.id === documentIdHint) ||
            (item.file?.name === file.name && item.file.size === file.size),
        );
        const documentId = existing?.id ?? documentIdHint ?? createDocumentId();
        const nextDocument: OpenDocument = {
          id: documentId,
          kind: "slides",
          name: file.name,
          file,
          deck,
          pageCount: deck.slides.length,
        };
        const next = existing
          ? openDocumentsRef.current.map((item) => (item.id === existing.id ? nextDocument : item))
          : [...openDocumentsRef.current, nextDocument];
        openDocumentsRef.current = next;
        setOpenDocuments(next);

        const session = syncContextRef.current?.session;
        const sharedPage = Number(session?.get("page"));
        const sharedStep = Number(session?.get("slideStep"));
        if (shareWithPeer && pendingPlaceRef.current?.documentId !== documentId) startAtTop(documentId);
        const joining = !shareWithPeer && session?.get("documentId") === documentId;
        showSlidesDocument(
          nextDocument,
          joining && Number.isInteger(sharedPage) ? sharedPage : 1,
          joining && Number.isFinite(sharedStep) ? sharedStep : 0,
        );
        setAwaitingPdf(false);
        setNotice(`${file.name} is ready on this board.`);

        if (shareWithPeer) {
          claimStudentViewRef.current();
          const context = syncContextRef.current;
          context?.doc.transact(() => {
            context.session.set("documentId", documentId);
            context.session.set("documentKind", "slides");
            context.session.set("page", 1);
            context.session.set("slideStep", 0);
          });
          void publishPdf(file, documentId);
        }
      } catch (error) {
        debugLog("could not open slides:", error instanceof Error ? `${error.name}: ${error.message}` : error);
        setPdfError("These slides could not be opened. Try saving them again as a .pptx file.");
      } finally {
        setPdfLoading(false);
      }
    },
    [publishPdf, showSlidesDocument, startAtTop],
  );

  /** Open a shared file: a PowerPoint deck or a PDF. */
  const loadDocumentFile = useCallback(
    (file: File, shareWithPeer: boolean, documentIdHint?: string) =>
      isPowerPointFile(file.name)
        ? loadSlidesFile(file, shareWithPeer, documentIdHint)
        : loadPdfFile(file, shareWithPeer, documentIdHint),
    [loadPdfFile, loadSlidesFile],
  );

  const openAqaChemistryBooklet = async () => {
    if (role !== "tutor") return;

    const existingDocument = openDocumentsRef.current.find(
      (document) => document.id === "aqa-chemistry-insert",
    );
    if (existingDocument) {
      activateDocument(existingDocument.id);
      return;
    }

    setPdfError("");
    try {
      const response = await fetch("/aqa-a-level-chemistry-insert.pdf");
      if (!response.ok) throw new Error("The AQA booklet could not be downloaded.");
      const booklet = await response.blob();
      const file = new File([booklet], "AQA A-Level Chemistry Data Booklet.pdf", {
        type: "application/pdf",
      });
      await loadPdfFile(file, true, "aqa-chemistry-insert");
    } catch {
      setPdfError("The saved AQA Chemistry booklet could not be opened. Please try again.");
    }
  };

  const createBlankDocument = () => {
    if (role !== "tutor") return;
    const blankDocument: OpenDocument = {
      id: createDocumentId(),
      kind: "blank",
      name: "Untitled notes",
      pageCount: 1,
    };
    const next = [...openDocumentsRef.current, blankDocument];
    openDocumentsRef.current = next;
    setOpenDocuments(next);
    setActiveDocumentId(blankDocument.id);
    startAtTop(blankDocument.id);
    setDocumentKind("blank");
    setDocumentName(blankDocument.name);
    setPdfFile(null);
    setPdfPagePreviews([]);
    pdfFileRef.current = null;
    pdfDocumentRef.current = null;
    pageCountRef.current = 1;
    setPageCount(1);
    setPageNumber(1);
    setPaperSize(DEFAULT_PAPER);
    setSelectedIds([]);
    clearHistory();
    pendingPdfRef.current = null;
    pendingPdfIdRef.current = null;
    pendingBlankDocumentRef.current = blankDocument.id;
    claimStudentViewRef.current();
    const context = syncContextRef.current;
    if (context) {
      context.doc.transact(() => {
        context.session.set("documentId", blankDocument.id);
        context.session.set("documentKind", "blank");
        context.session.set("page", 1);
        context.pdfMeta.clear();
        context.pdfChunks.clear();
      });
    }
    setNotice("Blank notes page ready.");
  };

  /**
   * Show an open document. `fromRemote` is the other tutor device switching:
   * follow it without writing anything back.
   */
  const activateDocument = (documentId: string, quiet = false, fromRemote = false) => {
    if (role !== "tutor") return;
    const document = openDocumentsRef.current.find((item) => item.id === documentId);
    if (!document) return;
    if (!fromRemote) claimStudentViewRef.current();
    const session = syncContextRef.current?.session;
    const sharedPage = Number(session?.get("page"));
    const sharedStep = Number(session?.get("slideStep"));
    // Come back to where this document was left, not to its first page.
    const place =
      fromRemote && document.kind === "slides" && Number.isInteger(sharedPage)
        ? { page: sharedPage, offset: 0 }
        : documentPlacesRef.current.get(document.id) ?? { page: 1, offset: 0 };
    const context = fromRemote ? null : syncContextRef.current;
    pendingPlaceRef.current = { documentId: document.id, place };
    const cachedPages = pagePreviewCacheRef.current.get(document.id);
    if (document.kind === "pdf" && document.file && document.document && cachedPages) {
      const startPage = Math.min(document.pageCount, Math.max(1, place.page));
      pendingBlankDocumentRef.current = null;
      pdfDocumentRef.current = document.document;
      pdfFileRef.current = document.file;
      setPdfFile(document.file);
      setDocumentKind("pdf");
      setDocumentName(document.name);
      setActiveDocumentId(document.id);
      pageCountRef.current = document.pageCount;
      setPageCount(document.pageCount);
      setPdfPagePreviews(cachedPages);
      setPaperSize({ width: cachedPages[0].width, height: cachedPages[0].height });
      setPageNumber(startPage);
      setSelectedIds([]);
      clearHistory();
      context?.doc.transact(() => {
        context.session.set("documentId", document.id);
        context.session.set("documentKind", "pdf");
        context.session.set("page", startPage);
      });
      if (!fromRemote) void publishPdf(document.file, document.id);
      return;
    }
    if (document.kind === "slides" && document.deck && document.file) {
      const startPage = Math.min(document.pageCount, Math.max(1, place.page));
      showSlidesDocument(document, startPage, fromRemote && Number.isFinite(sharedStep) ? sharedStep : 0);
      context?.doc.transact(() => {
        context.session.set("documentId", document.id);
        context.session.set("documentKind", "slides");
        context.session.set("page", startPage);
        context.session.set("slideStep", 0);
      });
      if (!fromRemote) void publishPdf(document.file, document.id);
      return;
    }
    if (document.kind === "sample" || document.kind === "blank") {
      setActiveDocumentId(document.id);
      setDocumentKind(document.kind);
      setDocumentName(document.name);
      pendingBlankDocumentRef.current = document.kind === "blank" ? document.id : null;
      setPdfFile(null);
      setPdfPagePreviews([]);
      pdfFileRef.current = null;
      pdfDocumentRef.current = null;
      pageCountRef.current = 1;
      setPageCount(1);
      setPageNumber(1);
      setPaperSize(DEFAULT_PAPER);
      setSelectedIds([]);
      clearHistory();
      context?.doc.transact(() => {
        context.session.set("documentId", document.id);
        context.session.set("documentKind", document.kind);
        context.session.set("page", 1);
        context.pdfMeta.clear();
        context.pdfChunks.clear();
      });
      if (!quiet) setNotice(`${document.name} is ready.`);
      return;
    }
    if (document.file) {
      pendingBlankDocumentRef.current = null;
      void loadDocumentFile(document.file, !fromRemote, document.id);
    }
  };

  const takeSnapshot = useCallback(
    (): BoardSnapshot => ({
      annotations: [...annotationsRef.current],
      images: [...imagesRef.current],
      textBoxes: [...textBoxesRef.current],
    }),
    [],
  );

  /** Starts a new undo step: everything changed here until the next one belongs to it. */
  const pushHistory = useCallback(() => undoManagerRef.current?.stopCapturing(), []);

  /**
   * Shares an edit that turned `base` into the next content. Only what this
   * edit changed is written: rewriting the rest resent the whole board each
   * time, and deleted ink the other person had added in the meantime.
   */
  const replaceSharedContent = useCallback(
    (
      base: BoardSnapshot,
      nextAnnotations: Annotation[],
      nextImages: PageImage[],
      nextTextBoxes: TextBox[] = base.textBoxes,
    ) => {
      const context = syncContextRef.current;
      if (!context) return;
      const apply = <T extends { id: string }>(shared: Y.Map<unknown>, before: T[], after: T[]) => {
        if (before === after) return;
        const old = new Map(before.map((item) => [item.id, item]));
        const kept = new Set<string>();
        after.forEach((item) => {
          kept.add(item.id);
          const previous = old.get(item.id);
          if (previous === item || shared.get(item.id) === item) return;
          // Deleted by the other person meanwhile: leave it deleted.
          if (previous && !shared.has(item.id)) return;
          shared.set(item.id, item);
        });
        before.forEach((item) => {
          if (!kept.has(item.id) && shared.has(item.id)) shared.delete(item.id);
        });
      };
      context.doc.transact(() => {
        apply(context.annotations, base.annotations, nextAnnotations);
        apply(context.images, base.images, nextImages);
        apply(context.textBoxes, base.textBoxes, nextTextBoxes);
      });
    },
    [],
  );

  const currentStudent = students.find((student) => student.code === sessionCode) ?? null;

  const workspaceSignature = () =>
    JSON.stringify([
      annotationsRef.current.map((annotation) => [annotation.id, annotation.points.length]),
      imagesRef.current.map((image) => [image.id, image.x, image.y]),
      textBoxesRef.current.map((textBox) => [textBox.id, textBox.text, textBox.x, textBox.y, textBox.lineSpacing]),
      paperMetaRef.current,
      openDocumentsRef.current.map((document) => document.id),
    ]);

  const collectWorkspace = async (): Promise<WorkspaceData> => {
    // Read the whole board before waiting on anything: the room can change
    // while files are being stored.
    const board = {
      activeDocumentId: activeDocumentIdRef.current,
      annotations: annotationsRef.current,
      images: imagesRef.current,
      textBoxes: textBoxesRef.current,
      paper: paperMetaRef.current,
    };
    const openIds = new Set(openDocumentsRef.current.map((document) => document.id));
    const missing = missingDocumentsRef.current.filter(
      (document) => !openIds.has(document.id) && !closedDocumentIdsRef.current.has(document.id),
    );
    const documents = await Promise.all(
      openDocumentsRef.current.map(async (document) => {
        if ((document.kind !== "pdf" && document.kind !== "slides") || !document.file) {
          return { id: document.id, kind: document.kind, name: document.name };
        }
        const fileKey = fileKeyFor(document.file);
        if (!savedFilesRef.current.has(fileKey)) {
          await saveFile(fileKey, document.file);
          savedFilesRef.current.add(fileKey);
        }
        return { id: document.id, kind: document.kind, name: document.name, fileKey };
      }),
    );
    // A file that would not load is kept in the list, so saving again never
    // drops it for good.
    return { ...board, documents: [...documents, ...missing] };
  };

  const persistWorkspace = async (room: string, saveLessonEntry: boolean) => {
    // Never save over a stored board that could not be read.
    if (room === "------" || saveBlockedRef.current) return;
    try {
      const data = await collectWorkspace();
      const now = Date.now();
      const items = data.annotations.length + data.images.length + data.textBoxes.length;
      // The main device's board is the record; a second one keeps the lesson
      // copy below, so the work is on two devices.
      if (!secondDeviceRef.current) {
        const previous = savedItemsRef.current;
        if (previous?.room === room && previous.items >= 10 && items < previous.items / 2) {
          // Much of the board just went: keep the fuller copy in Lessons.
          const fuller = await loadWorkspace(room).catch(() => undefined);
          if (fuller) {
            const name = loadStudents().find((candidate) => candidate.code === room)?.name ?? "Quick session";
            await saveLesson({
              ...fuller,
              id: `${room}:backup:${now}`,
              studentName: name,
              title: `${name} · backup before a large delete`,
              startedAt: fuller.updatedAt,
            });
          }
        }
        await saveWorkspace({ ...data, room, updatedAt: now });
        savedItemsRef.current = { room, items };
        if (items > 0) markSaved(room);
      }
      const hasWork = items > 0;
      if (!saveLessonEntry || !hasWork) return;
      const id = lessonIdFor(room);
      const existing = await getLesson(id);
      const student = loadStudents().find((candidate) => candidate.code === room);
      const documentNames = data.documents
        .filter((document) => document.kind !== "sample")
        .map((document) => document.name.replace(/\.(pdf|pptx)$/i, ""));
      await saveLesson({
        ...data,
        id,
        room,
        studentName: student?.name ?? "Quick session",
        title:
          existing?.title ??
          `${student?.name ?? "Lesson"} · ${documentNames.slice(0, 2).join(", ") || "Notes"}`,
        startedAt: existing?.startedAt ?? now,
        updatedAt: now,
      });
    } catch {
      setNotice("This lesson could not be saved in the browser. Export a PDF to keep a copy.");
    }
  };

  const applyWorkspace = async (data: WorkspaceData, publish: boolean) => {
    const documents: OpenDocument[] = [];
    const missing: StoredDocument[] = [];
    for (const stored of data.documents) {
      if (stored.kind === "pdf" || stored.kind === "slides") {
        const blob = stored.fileKey ? await loadFile(stored.fileKey).catch(() => undefined) : undefined;
        if (!blob) {
          missing.push(stored);
          continue;
        }
        if (stored.fileKey) savedFilesRef.current.add(stored.fileKey);
        documents.push({
          id: stored.id,
          kind: stored.kind,
          name: stored.name,
          file: new File([blob], stored.name, { type: fileTypeFor(stored.name) }),
          pageCount: 1,
        });
      } else {
        documents.push({ id: stored.id, kind: stored.kind, name: stored.name, pageCount: 1 });
      }
    }
    missingDocumentsRef.current = missing;
    if (missing.length > 0) {
      setNotice(`Could not load ${missing.map((document) => document.name).join(", ")}. Press Refresh to try again, or open the file again.`);
    }
    if (documents.length === 0) {
      documents.push({ id: createDocumentId(), kind: "blank", name: "Untitled notes", pageCount: 1 });
    }
    const nextAnnotations = data.annotations as Annotation[];
    const nextImages = data.images as PageImage[];
    const nextTextBoxes = data.textBoxes as TextBox[];
    openDocumentsRef.current = documents;
    setOpenDocuments(documents);
    annotationsRef.current = nextAnnotations;
    imagesRef.current = nextImages;
    textBoxesRef.current = nextTextBoxes;
    setAnnotations(nextAnnotations);
    setImages(nextImages);
    setTextBoxes(nextTextBoxes);
    paperMetaRef.current = data.paper as Record<string, PaperMeta>;
    setPaperMeta(paperMetaRef.current);
    setSelectedIds([]);
    setEditingTextId(null);
    clearHistory();
    if (publish) {
      const context = syncContextRef.current;
      // Everything in the room gives way to the reopened lesson.
      replaceSharedContent(
        {
          annotations: Array.from(context?.annotations.values() ?? []) as Annotation[],
          images: Array.from(context?.images.values() ?? []) as PageImage[],
          textBoxes: Array.from(context?.textBoxes.values() ?? []) as TextBox[],
        },
        nextAnnotations,
        nextImages,
        nextTextBoxes,
      );
      context?.doc.transact(() => {
        Array.from(context.paper.keys()).forEach((key) => context.paper.delete(key));
        Object.entries(paperMetaRef.current).forEach(([id, meta]) => context.paper.set(id, meta));
      });
      clearHistory();
    }
    const active =
      documents.find((document) => document.id === data.activeDocumentId) ?? documents[0];
    activateDocument(active.id, true);
  };

  useEffect(() => {
    applyWorkspaceRef.current = applyWorkspace;
    activateDocumentRef.current = activateDocument;
  });

  useEffect(() => {
    paperMetaRef.current = paperMeta;
  }, [paperMeta]);

  useEffect(() => {
    const timer = window.setTimeout(() => setStudents(loadStudents()), 0);
    return () => window.clearTimeout(timer);
  }, []);

  // Restore this room's board (or the lesson being reopened) for the tutor.
  useEffect(() => {
    if (role !== "tutor" || sessionCode === "------") return;
    let cancelled = false;
    const timer = window.setTimeout(async () => {
      if (secondDeviceRef.current) {
        // The main device's board is the record; this one mirrors the room.
        setBoardHydrated(true);
        return;
      }
      setBoardHydrated(false);
      hydratedSignatureRef.current = null;
      const pendingLesson =
        pendingLessonRef.current?.room === sessionCode ? pendingLessonRef.current : null;
      pendingLessonRef.current = null;
      saveBlockedRef.current = false;
      savedItemsRef.current = null;
      missingDocumentsRef.current = [];
      let record: WorkspaceData | undefined = pendingLesson ?? undefined;
      if (!record) {
        try {
          record = await loadWorkspace(sessionCode);
        } catch {
          // The saved board is there but would not open: leave it untouched.
          if (cancelled) return;
          saveBlockedRef.current = true;
          setStorageWarning("Your saved board could not be read, so nothing is being saved over it. Press Refresh to try again.");
        }
      }
      if (cancelled) return;
      if (!record && !saveBlockedRef.current) {
        if (wasSaved(sessionCode)) {
          setStorageWarning("This browser has cleared its saved copy of this board, usually because the disk is nearly full. Free up space, and export a PDF after each lesson.");
        }
        record = await migrateLegacyBoard();
      }
      if (cancelled) return;
      if (record) {
        savedItemsRef.current = {
          room: sessionCode,
          items: record.annotations.length + record.images.length + record.textBoxes.length,
        };
      }
      if (record) await applyWorkspaceRef.current?.(record, false);
      if (!cancelled) setBoardHydrated(true);
    }, 0);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [role, sessionCode]);

  // Save the board a moment after each change.
  useEffect(() => {
    if (!boardHydrated || role !== "tutor" || sessionCode === "------") return;
    const now = Date.now();
    if (unsavedSinceRef.current === null) unsavedSinceRef.current = now;
    // Copying the board takes a moment, so wait for a pause in the writing,
    // but never longer than ten seconds.
    const quiet = secondDeviceRef.current ? 6000 : 2000;
    const save = () => {
      if (currentStrokeRef.current.length > 0) {
        timer = window.setTimeout(save, 400);
        return;
      }
      unsavedSinceRef.current = null;
      const signature = workspaceSignature();
      if (hydratedSignatureRef.current === null) hydratedSignatureRef.current = signature;
      void persistWorkspace(sessionCode, signature !== hydratedSignatureRef.current);
    };
    let timer = window.setTimeout(save, Math.max(0, Math.min(quiet, unsavedSinceRef.current + 10_000 - now)));
    return () => window.clearTimeout(timer);
    // workspaceSignature and persistWorkspace read refs; these are the triggers.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [annotations, boardHydrated, images, openDocuments, activeDocumentId, paperMeta, role, sessionCode, textBoxes]);

  // Refresh saves, then loads a fresh copy of the page: a changed address skips
  // the browser's cached page, and the board comes back from storage and peers.
  const saveNow = async () => {
    if (role !== "tutor" || !boardHydrated) return;
    const signature = workspaceSignature();
    if (hydratedSignatureRef.current === null) hydratedSignatureRef.current = signature;
    await persistWorkspace(sessionCode, signature !== hydratedSignatureRef.current);
  };
  useEffect(() => {
    saveNowRef.current = saveNow;
  });
  // Ask the browser not to clear the saved boards when the disk fills up,
  // and save straight away when the board is put in the background.
  useEffect(() => {
    if (role !== "tutor") return;
    void keepStorage();
    const onHidden = () => {
      if (document.visibilityState === "hidden") void saveNowRef.current();
    };
    document.addEventListener("visibilitychange", onHidden);
    return () => document.removeEventListener("visibilitychange", onHidden);
  }, [role]);
  const hardRefresh = async () => {
    await saveNow();
    const url = new URL(window.location.href);
    url.searchParams.set("v", Date.now().toString(36));
    window.location.replace(url.toString());
  };

  const switchRoom = async (nextCode: string, lesson?: LessonRecord) => {
    if (role !== "tutor") return;
    if (nextCode === sessionCode) {
      if (lesson) await applyWorkspace(lesson, true);
      return;
    }
    await persistWorkspace(sessionCode, false);
    pendingLessonRef.current = lesson ?? null;
    // Start the new room from a clean board; its saved board loads next.
    const blank: OpenDocument = {
      id: createDocumentId(),
      kind: "blank",
      name: "Untitled notes",
      pageCount: 1,
    };
    openDocumentsRef.current = [blank];
    setOpenDocuments([blank]);
    annotationsRef.current = [];
    imagesRef.current = [];
    textBoxesRef.current = [];
    setAnnotations([]);
    setImages([]);
    setTextBoxes([]);
    paperMetaRef.current = {};
    setPaperMeta({});
    pendingPdfRef.current = null;
    pendingPdfIdRef.current = null;
    activateDocument(blank.id, true);
    setSessionCode(nextCode);
    window.history.replaceState(null, "", `/tutoring?room=${nextCode}&role=tutor`);
    setConnectionStatus("starting");
  };

  const selectStudent = (value: string) => {
    if (value === "quick") {
      const quickCode = window.localStorage.getItem(SESSION_STORAGE_KEY) || createSessionCode();
      window.localStorage.setItem(SESSION_STORAGE_KEY, quickCode);
      void switchRoom(quickCode).then(() => setNotice("Switched to a quick session."));
      return;
    }
    const student = students.find((candidate) => candidate.id === value);
    if (!student) return;
    void switchRoom(student.code).then(() =>
      setNotice(`Opened ${student.name}'s board. Their invite link never changes.`),
    );
  };

  const addStudent = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const name = newStudentName.trim();
    if (!name) return;
    const student: SavedStudent = {
      id: `student-${Date.now().toString(36)}`,
      name,
      code: createStudentCode(name),
    };
    const next = [...students, student];
    setStudents(next);
    saveStudents(next);
    setNewStudentName("");
    void switchRoom(student.code).then(() =>
      setNotice(`${name} added. Send them the invite link once; it always opens their board.`),
    );
  };

  const openLessons = async () => {
    setLessonsOpen(true);
    setConfirmDeleteLessonId(null);
    await persistWorkspace(sessionCode, workspaceSignature() !== hydratedSignatureRef.current);
    setLessons(await listLessons().catch(() => []));
  };

  const openLesson = async (lesson: LessonRecord) => {
    setLessonsOpen(false);
    await switchRoom(lesson.room, lesson);
    setNotice(`Reopened “${lesson.title}”.`);
  };

  const renameLesson = async (lesson: LessonRecord, title: string) => {
    const trimmed = title.trim();
    if (!trimmed || trimmed === lesson.title) return;
    const updated = { ...lesson, title: trimmed };
    await saveLesson(updated);
    setLessons((current) => current.map((item) => (item.id === lesson.id ? updated : item)));
  };

  const removeLesson = async (lesson: LessonRecord) => {
    if (confirmDeleteLessonId !== lesson.id) {
      setConfirmDeleteLessonId(lesson.id);
      return;
    }
    await deleteLesson(lesson.id);
    setConfirmDeleteLessonId(null);
    setLessons((current) => current.filter((item) => item.id !== lesson.id));
  };

  useEffect(() => {
    const context = syncContextRef.current;
    if (!boardHydrated || role !== "tutor" || !context || sharedSeededRef.current) {
      return;
    }
    if (secondDeviceRef.current) {
      sharedSeededRef.current = true;
      return;
    }
    // Merge this device's saved board into the room item by item. Another
    // device (a second tutor device or the student) may hold only part of it,
    // say the text but not the ink, so "the room has something" is not enough.
    // Items the room has seen erased stay erased.
    const known = (map: Y.Map<unknown>, id: string) =>
      (map as unknown as { _map: Map<string, unknown> })._map.has(id);
    context.doc.transact(() => {
      annotationsRef.current.forEach((annotation) => {
        if (!known(context.annotations, annotation.id)) context.annotations.set(annotation.id, annotation);
      });
      imagesRef.current.forEach((image) => {
        if (!known(context.images, image.id)) context.images.set(image.id, image);
      });
      textBoxesRef.current.forEach((textBox) => {
        if (!known(context.textBoxes, textBox.id)) context.textBoxes.set(textBox.id, textBox);
      });
      Object.entries(paperMetaRef.current).forEach(([id, meta]) => {
        if (!known(context.paper, id)) context.paper.set(id, meta);
      });
    }, "restore");
    sharedSeededRef.current = true;
    // Take in what the room had that this device did not.
    readBoardRef.current();
  }, [boardHydrated, role, syncGeneration]);

  // Share which tabs the tutor has open, so closing one closes it for the
  // student too.
  // With two tutor devices, each keeps the other's tabs: ones it has not
  // received yet stay in the list, and only tabs closed here are dropped.
  useEffect(() => {
    if (role !== "tutor") return;
    const context = syncContextRef.current;
    if (!context) return;
    // The saved tabs are still loading: do not share a placeholder list.
    if (!boardHydrated) return;
    // A second device waits to learn the room's tabs before writing any.
    if (secondDeviceRef.current && remoteTabIdsRef.current === null) return;
    const local = openDocuments.map(({ id, kind, name }) => ({ id, kind, name }));
    local.forEach((tab) => closedDocumentIdsRef.current.delete(tab.id));
    // A closed tab that has been opened again counts as open.
    const closedShared = context.session.get("closedDocuments");
    if (Array.isArray(closedShared) && closedShared.some((id) => local.some((tab) => tab.id === id))) {
      context.session.set(
        "closedDocuments",
        closedShared.filter((id) => !local.some((tab) => tab.id === id)),
      );
    }
    const shared = readSharedTabs(context.session.get("documents"));
    const list: typeof local = [];
    for (const tab of shared) {
      if (closedDocumentIdsRef.current.has(tab.id)) continue;
      const mine = local.find((item) => item.id === tab.id);
      if (mine) list.push(mine);
      else if (tab.kind === "pdf" || tab.kind === "slides") list.push(tab); // Its file is still on the way here.
    }
    local.forEach((tab) => {
      if (!list.some((item) => item.id === tab.id)) list.push(tab);
    });
    if (JSON.stringify(context.session.get("documents")) !== JSON.stringify(list)) {
      context.session.set("documents", list);
    }
  }, [boardHydrated, openDocuments, role, syncGeneration]);

  const pageNumberRef = useRef(pageNumber);
  useEffect(() => {
    pageNumberRef.current = pageNumber;
  }, [pageNumber]);

  /** The page filling the middle of the tutor's screen, and how much of it shows. */
  const measureTutorView = useCallback((): FollowView | null => {
    const stage = stageRef.current;
    if (!stage) return null;
    const stageBounds = stage.getBoundingClientRect();
    const top = stageBounds.top + stage.clientTop;
    const left = stageBounds.left + stage.clientLeft;
    const width = stage.clientWidth;
    const height = stage.clientHeight;
    const middle = top + height / 2;
    let best: { page: number; bounds: DOMRect; score: number } | null = null;
    pageElementsRef.current.forEach((element, page) => {
      const bounds = element.getBoundingClientRect();
      if (bounds.width <= 0 || bounds.height <= 0) return;
      const overlap = Math.max(0, Math.min(bounds.bottom, top + height) - Math.max(bounds.top, top));
      // Prefer the page under the middle of the screen, then the most visible.
      // A short page being used counts first while all of it shows.
      const inUse = page === pageNumberRef.current && overlap >= bounds.height - 2;
      const score = (inUse ? height * 2 : 0) + (bounds.top <= middle && bounds.bottom >= middle ? height : 0) + overlap;
      if (!best || score > best.score) best = { page, bounds, score };
    });
    if (!best) return null;
    const { page, bounds } = best as { page: number; bounds: DOMRect };
    const x0 = Math.max(0, (left - bounds.left) / bounds.width);
    const y0 = Math.max(0, (top - bounds.top) / bounds.height);
    const x1 = Math.min(1, (left + width - bounds.left) / bounds.width);
    const y1 = Math.min(1, (top + height - bounds.top) / bounds.height);
    if (x1 <= x0 || y1 <= y0) {
      return { documentId: activeDocumentIdRef.current, page, x: 0, y: 0, w: 1, h: 1 };
    }
    return {
      documentId: activeDocumentIdRef.current,
      page,
      x: x0,
      y: y0,
      w: x1 - x0,
      h: y1 - y0,
    };
  }, []);

  /** Whether this tutor device is the one the student's view follows. */
  const leadsStudentView = useCallback(() => {
    const session = syncContextRef.current?.session;
    if (!session) return true;
    if (session.get("mirrorTutors") === true) {
      // Mirrored: the device used last drives the other device and the student.
      const leader = session.get("leader");
      return !leader || leader === deviceIdRef.current;
    }
    const target = session.get("followDevice") === "second" ? "second" : "main";
    return target === (secondDeviceRef.current ? "second" : "main");
  }, []);

  const syncTutorViewport = useCallback(() => {
    const context = syncContextRef.current;
    if (roleRef.current !== "tutor" || !context) return;
    const activeDocument = openDocumentsRef.current.find(
      (document) => document.id === activeDocumentIdRef.current,
    );
    const view = measureTutorView();
    if (view) {
      const stage = stageRef.current;
      const element = pageElementsRef.current.get(view.page);
      // While a switched-to document is still being positioned, the stage
      // briefly shows the wrong place; do not record it.
      if (stage && element && !pendingPlaceRef.current) {
        const offset =
          (stage.getBoundingClientRect().top - element.getBoundingClientRect().top) /
          Math.max(1, element.getBoundingClientRect().height);
        documentPlacesRef.current.set(view.documentId, { page: view.page, offset });
      }
    }
    // With two tutor devices, only the one used last moves the student.
    if (!leadsStudentView()) return;
    context.doc.transact(() => {
      context.session.set("documentId", activeDocumentIdRef.current);
      context.session.set("documentKind", activeDocument?.kind ?? "sample");
      if (view) {
        const previous = readFollowView(context.session.get("view"));
        const changed =
          !previous ||
          previous.documentId !== view.documentId ||
          previous.page !== view.page ||
          Math.abs(previous.x - view.x) > 0.002 ||
          Math.abs(previous.y - view.y) > 0.002 ||
          Math.abs(previous.w - view.w) > 0.002 ||
          Math.abs(previous.h - view.h) > 0.002;
        if (changed) context.session.set("view", view);
        if (context.session.get("tutorZoom") !== zoomRef.current) context.session.set("tutorZoom", zoomRef.current);
        if (context.session.get("page") !== view.page) context.session.set("page", view.page);
      }
    });
  }, [leadsStudentView, measureTutorView]);

  const scheduleTutorViewportSync = useCallback(() => {
    if (roleRef.current !== "tutor" || viewportSyncFrameRef.current !== null) {
      return;
    }
    viewportSyncFrameRef.current = window.requestAnimationFrame(() => {
      viewportSyncFrameRef.current = null;
      syncTutorViewport();
    });
  }, [syncTutorViewport]);

  useEffect(() => {
    if (role !== "tutor") return;
    scheduleTutorViewportSync();
  }, [role, scheduleTutorViewportSync, zoom, pageNumber, pdfPagePreviews.length, activeDocumentId]);

  /** While the tutor devices mirror each other, the one being used leads. */
  const claimStudentView = useCallback(() => {
    const context = syncContextRef.current;
    if (roleRef.current !== "tutor" || !context) return;
    if (context.session.get("mirrorTutors") !== true) return;
    if (context.session.get("leader") === deviceIdRef.current) return;
    context.session.set("leader", deviceIdRef.current);
    scheduleTutorViewportSync();
  }, [scheduleTutorViewportSync]);

  useEffect(() => {
    claimStudentViewRef.current = claimStudentView;
  }, [claimStudentView]);

  /** The page at (or nearest to) a client position, and how far across and down it. */
  const pageSpotAt = useCallback((x: number, y: number) => {
    let best: { page: number; rect: DOMRect; distance: number } | null = null;
    pageElementsRef.current.forEach((element, page) => {
      if (!element.isConnected) return;
      const rect = element.getBoundingClientRect();
      if (rect.height === 0) return;
      const distance = y < rect.top ? rect.top - y : y > rect.bottom ? y - rect.bottom : 0;
      if (!best || distance < best.distance) best = { page, rect, distance };
    });
    const found = best as { page: number; rect: DOMRect; distance: number } | null;
    return found
      ? {
          page: found.page,
          fx: (x - found.rect.left) / found.rect.width,
          fy: (y - found.rect.top) / found.rect.height,
        }
      : null;
  }, []);

  // Track the stage size: the tutor resends their view when it changes, and
  // the student refits the tutor's view to it.
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage || typeof ResizeObserver === "undefined") return;
    let width = stage.clientWidth;
    const observer = new ResizeObserver(() => {
      // Turning the iPad or resizing the window changes the page size: keep
      // the same part of the same page at the top.
      if (stage.clientWidth !== width && stage.scrollTop > 0 && !followLockedRef.current && !zoomAnchorRef.current) {
        const view = stage.getBoundingClientRect();
        const ax = view.left + view.width / 2;
        const spot = pageSpotAt(ax, view.top);
        if (spot) zoomAnchorRef.current = { ...spot, ax, ay: view.top };
      }
      width = stage.clientWidth;
      setStageSize({ width: stage.clientWidth, height: stage.clientHeight });
      if (roleRef.current === "tutor") scheduleTutorViewportSync();
    });
    observer.observe(stage);
    return () => observer.disconnect();
  }, [pageSpotAt, scheduleTutorViewportSync]);

  // React registers wheel and touch handlers as passive, so stop the browser's
  // own page zoom here; the board handles pinch and ⌘/Ctrl+scroll itself.
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const blockWheel = (event: globalThis.WheelEvent) => {
      const following = followLockedRef.current;
      if (event.ctrlKey || event.metaKey || following) event.preventDefault();
    };
    const blockPinch = (event: globalThis.TouchEvent) => {
      if (event.touches.length > 1) event.preventDefault();
    };
    // iPad Safari reads two quick Apple Pencil strokes as a double-tap (or a
    // text-selection press) and cancels the second. Pointer events still
    // arrive, so swallowing the stylus's touch events stops that gesture
    // handling without affecting drawing or finger scrolling.
    const isStylus = (event: globalThis.TouchEvent) =>
      Array.from(event.changedTouches).some(
        (touch) => (touch as Touch & { touchType?: string }).touchType === "stylus",
      );
    const blockStylus = (event: globalThis.TouchEvent) => {
      if (isStylus(event) && event.cancelable) event.preventDefault();
    };
    const blockDoubleTap = (event: MouseEvent) => event.preventDefault();
    stage.addEventListener("wheel", blockWheel, { passive: false });
    stage.addEventListener("touchmove", blockPinch, { passive: false });
    stage.addEventListener("touchstart", blockStylus, { passive: false });
    stage.addEventListener("touchmove", blockStylus, { passive: false });
    stage.addEventListener("touchend", blockStylus, { passive: false });
    stage.addEventListener("dblclick", blockDoubleTap);
    return () => {
      stage.removeEventListener("wheel", blockWheel);
      stage.removeEventListener("touchmove", blockPinch);
      stage.removeEventListener("touchstart", blockStylus);
      stage.removeEventListener("touchmove", blockStylus);
      stage.removeEventListener("touchend", blockStylus);
      stage.removeEventListener("dblclick", blockDoubleTap);
    };
  }, []);

  // Resume where the tutor left a document once its pages have laid out.
  useEffect(() => {
    const pending = pendingPlaceRef.current;
    if (!pending || pending.documentId !== activeDocumentId) return;
    if (documentKind === "pdf" && pdfPagePreviews.length < pending.place.page) return;
    const frame = window.requestAnimationFrame(() => {
      const stage = stageRef.current;
      const element = pageElementsRef.current.get(pending.place.page);
      if (!stage || !element) return;
      pendingPlaceRef.current = null;
      if (pending.place.page === 1 && pending.place.offset <= 0) {
        stage.scrollTop = 0;
        setPageNumber(1);
        scheduleTutorViewportSync();
        return;
      }
      const shift =
        element.getBoundingClientRect().top -
        stage.getBoundingClientRect().top +
        pending.place.offset * element.getBoundingClientRect().height;
      stage.scrollTop += shift;
      setPageNumber(pending.place.page);
      scheduleTutorViewportSync();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [activeDocumentId, documentKind, pdfPagePreviews.length, scheduleTutorViewportSync]);

  const updatePage = (nextPage: number, source: "local" | "remote" = "local") => {
    if (
      source === "local" &&
      roleRef.current === "student" &&
      studentViewModeRef.current === "follow"
    ) {
      setNotice("The tutor controls the page while Follow tutor is enabled.");
      return;
    }

    const removed = paperMetaRef.current[activeDocumentIdRef.current]?.removed;
    let boundedPage = Math.min(pageCountRef.current, Math.max(1, nextPage));
    if (removed?.includes(boundedPage)) {
      const direction = nextPage < pageNumber ? -1 : 1;
      boundedPage =
        nextShownPage(boundedPage, direction, pageCountRef.current, removed) ??
        nextShownPage(boundedPage, direction === 1 ? -1 : 1, pageCountRef.current, removed) ??
        boundedPage;
    }
    setPageNumber(boundedPage);
    // A new slide starts before its first click.
    slideStepRef.current = 0;
    setSlideStep(0);
    window.requestAnimationFrame(() => {
      pageElementsRef.current.get(boundedPage)?.scrollIntoView({
        behavior: "auto",
        block: "start",
      });
      if (roleRef.current === "tutor") scheduleTutorViewportSync();
    });
    if (pdfDocumentRef.current) {
      void renderPdfPage(pdfDocumentRef.current, boundedPage);
    }
    if (source === "local" && roleRef.current === "tutor") {
      claimStudentView();
      const activeDocument = openDocumentsRef.current.find(
        (document) => document.id === activeDocumentIdRef.current,
      );
      const context = syncContextRef.current;
      context?.doc.transact(() => {
        context.session.set("documentId", activeDocumentIdRef.current);
        context.session.set("documentKind", activeDocument?.kind ?? "sample");
        context.session.set("page", boundedPage);
        context.session.set("slideStep", 0);
      });
      scheduleTutorViewportSync();
    }
  };

  /** Student follow view: zoom by `factor`, keeping the point at `anchor` (stage px) still. */
  const zoomFollowView = (factor: number, anchor?: { x: number; y: number }) => {
    const inputs = followInputsRef.current;
    const layout = inputs?.layout;
    if (!inputs || !layout) return;
    const nextZoom = Math.min(FOLLOW_MAX_ZOOM, Math.max(1, inputs.zoom * factor));
    if (nextZoom === inputs.zoom) return;
    const point = anchor ?? { x: stageSize.width / 2, y: stageSize.height / 2 };
    const pageX = (point.x - layout.x) / layout.scale;
    const pageY = (point.y - layout.y) / layout.scale;
    const nextScale = layout.fit * nextZoom;
    const wanted = {
      x: (stageSize.width / 2 - point.x) / nextScale + pageX - layout.centerX,
      y: (stageSize.height / 2 - point.y) / nextScale + pageY - layout.centerY,
    };
    const clamped = computeFollowLayout(inputs.view, stageSize, inputs.aspect, nextZoom, wanted);
    inputs.zoom = nextZoom;
    if (clamped) inputs.layout = clamped;
    setFollowZoom(nextZoom);
    setFollowPan(clamped?.pan ?? { x: 0, y: 0 });
  };

  const panFollowView = (deltaX: number, deltaY: number) => {
    const inputs = followInputsRef.current;
    const layout = inputs?.layout;
    if (!inputs || !layout || inputs.zoom <= 1.001) return;
    const wanted = {
      x: layout.pan.x + deltaX / layout.scale,
      y: layout.pan.y + deltaY / layout.scale,
    };
    const clamped = computeFollowLayout(inputs.view, stageSize, inputs.aspect, inputs.zoom, wanted);
    if (!clamped) return;
    inputs.layout = clamped;
    setFollowPan(clamped.pan);
  };

  const resetFollowView = () => {
    setFollowZoom(1);
    setFollowPan({ x: 0, y: 0 });
  };

  /** Slides: play the next animation click, or move to the next slide (and back). */
  const stepSlides = (direction: 1 | -1) => {
    const document = openDocumentsRef.current.find((item) => item.id === activeDocumentIdRef.current);
    const deck = document?.deck;
    if (!deck) return;
    if (roleRef.current === "student" && studentViewModeRef.current === "follow") {
      setNotice("Your tutor moves through the slides while Follow tutor is on.");
      return;
    }
    const slide = deck.slides[pageNumber - 1];
    if (!slide) return;
    const clicks = roleRef.current === "student" ? 0 : slideClicks(slide);
    const step = slideStepRef.current;
    const setStep = (next: number) => {
      slideStepRef.current = next;
      setSlideStep(next);
      if (roleRef.current === "tutor") {
        claimStudentView();
        syncContextRef.current?.session.set("slideStep", next);
      }
    };
    if (direction > 0) {
      if (step < clicks) setStep(step + 1);
      else {
        const next = nextShownPage(pageNumber, 1, deck.slides.length, activePaper.removed);
        if (next) updatePage(next);
      }
      return;
    }
    if (step > 0 && clicks > 0) {
      setStep(Math.min(step, clicks) - 1);
    } else {
      // Back onto the previous slide as it finished.
      const previousPage = nextShownPage(pageNumber, -1, deck.slides.length, activePaper.removed);
      if (!previousPage) return;
      updatePage(previousPage);
      const previous = deck.slides[previousPage - 1];
      if (previous && roleRef.current === "tutor") setStep(slideClicks(previous));
    }
  };
  const stepSlidesRef = useRef(stepSlides);
  useEffect(() => {
    stepSlidesRef.current = stepSlides;
  });

  // Arrow keys, Page Up/Down and Space step through slides, as in PowerPoint.
  useEffect(() => {
    if (documentKind !== "slides") return;
    const onKey = (event: globalThis.KeyboardEvent) => {
      const target = event.target;
      if (target instanceof Element && target.closest("textarea, input, select, [contenteditable='true'], [role='dialog']")) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (["ArrowRight", "ArrowDown", "PageDown", " "].includes(event.key)) {
        event.preventDefault();
        stepSlidesRef.current(1);
      } else if (["ArrowLeft", "ArrowUp", "PageUp"].includes(event.key)) {
        event.preventDefault();
        stepSlidesRef.current(-1);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [documentKind]);

  /**
   * Zoom the board (not in follow view) so the point at `anchor` (client px,
   * default: the middle of the stage) stays put. Zoom resizes the pages
   * rather than scaling them, so scrolling and page positions stay exact.
   */
  const zoomBoard = (nextZoom: (current: number) => number, anchor?: { x: number; y: number }) => {
    const stage = stageRef.current;
    const current = zoomRef.current;
    const next = Math.min(BOARD_MAX_ZOOM, Math.max(BOARD_MIN_ZOOM, Number(nextZoom(current).toFixed(3))));
    if (!stage || Math.abs(next - current) < 0.001) return;
    claimStudentView();
    const stageRect = stage.getBoundingClientRect();
    const ax = anchor?.x ?? stageRect.left + stageRect.width / 2;
    const ay = anchor?.y ?? stageRect.top + stageRect.height / 2;
    const spot = pageSpotAt(ax, ay);
    zoomAnchorRef.current = spot ? { ...spot, ax, ay } : null;
    zoomRef.current = next;
    setZoom(next);
  };

  /**
   * Mirror the other tutor device: show the same part of the same page. The
   * visible width is matched (screens differ in shape), with the top-left
   * corner of that area at the top-left of this screen.
   */
  const applyMirrorView = (view: FollowView, leaderZoom: number) => {
    const stage = stageRef.current;
    const element = pageElementsRef.current.get(view.page);
    if (!stage || !element || view.documentId !== activeDocumentIdRef.current) return;
    // Fingers on this screen win over the other device's view.
    if (pinchHoldRef.current) return;
    const rect = element.getBoundingClientRect();
    if (rect.width <= 0) return;
    const current = zoomRef.current;
    const wanted = view.w >= 0.995 ? leaderZoom : (current * stage.clientWidth) / (view.w * rect.width);
    const next = Math.min(BOARD_MAX_ZOOM, Math.max(BOARD_MIN_ZOOM, Number(wanted.toFixed(3))));
    const stageRect = stage.getBoundingClientRect();
    const ax = stageRect.left + stage.clientLeft;
    const ay = stageRect.top + stage.clientTop;
    if (Math.abs(next - current) < 0.005) {
      stage.scrollLeft += rect.left + view.x * rect.width - ax;
      stage.scrollTop += rect.top + view.y * rect.height - ay;
      return;
    }
    zoomAnchorRef.current = { page: view.page, fx: view.x, fy: view.y, ax, ay };
    zoomRef.current = next;
    setZoom(next);
  };
  useEffect(() => {
    applyMirrorViewRef.current = applyMirrorView;
  });

  const handleStageWheel = (event: WheelEvent<HTMLDivElement>) => {
    if (followLockedRef.current) {
      event.preventDefault();
      event.stopPropagation();
      if (event.ctrlKey || event.metaKey) {
        const stage = event.currentTarget.getBoundingClientRect();
        // Trackpad pinches send small deltas; cap mouse-wheel notches.
        zoomFollowView(Math.exp(-Math.max(-25, Math.min(25, event.deltaY)) * 0.01), {
          x: event.clientX - stage.left,
          y: event.clientY - stage.top,
        });
      } else {
        panFollowView(event.deltaX, event.deltaY);
      }
      return;
    }
    if (event.ctrlKey || event.metaKey) {
      // Trackpad pinch (and Ctrl/⌘+wheel); ordinary scrolling stays native.
      event.preventDefault();
      const factor = Math.exp(-Math.max(-25, Math.min(25, event.deltaY)) * 0.01);
      zoomBoard((current) => current * factor, { x: event.clientX, y: event.clientY });
    }
  };

  const handleStageScroll = () => {
    if (followLockedRef.current) {
      // The follow view is positioned by transform; never let it scroll.
      const stage = stageRef.current;
      if (stage && (stage.scrollTop !== 0 || stage.scrollLeft !== 0)) {
        stage.scrollTop = 0;
        stage.scrollLeft = 0;
      }
      return;
    }
    if (roleRef.current === "tutor") scheduleTutorViewportSync();
  };

  const handleStageKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (
      roleRef.current !== "student" ||
      studentViewModeRef.current !== "follow"
    ) {
      return;
    }
    // Typing in a text box needs Space, arrows, Home and End.
    const target = event.target as HTMLElement;
    if (target.closest("textarea, input, select, [contenteditable='true']")) return;
    if (["ArrowDown", "ArrowUp", "PageDown", "PageUp", "Home", "End", " "].includes(event.key)) {
      event.preventDefault();
      event.stopPropagation();
    }
  };

  const touchCenter = (touches: TouchPointList) => ({
    x: Array.from(touches).reduce((sum, touch) => sum + touch.clientX, 0) / touches.length,
    y: Array.from(touches).reduce((sum, touch) => sum + touch.clientY, 0) / touches.length,
  });

  const touchDistance = (touches: TouchPointList) => {
    if (touches.length < 2) return 0;
    const [first, second] = [touches[0], touches[1]];
    return Math.hypot(second.clientX - first.clientX, second.clientY - first.clientY);
  };

  // A resting palm plus the Apple Pencil is not a two-finger pinch: only
  // count fingers, or the palm cancels the stroke being written.
  const fingersOf = (touches: TouchEvent<HTMLDivElement>["touches"]) =>
    Array.from(touches).filter(
      (touch) => (touch as Touch & { touchType?: string }).touchType !== "stylus",
    );

  const handleStageTouchStart = (event: TouchEvent<HTMLDivElement>) => {
    if (penDownRef.current || fingersOf(event.touches).length < 2) return;
    touchGestureRef.current = true;
    currentStrokeRef.current = [];
    draftSignal.set(null);
    if (liveStrokeIdRef.current) {
      syncContextRef.current?.liveStrokes.delete(liveStrokeIdRef.current);
      liveStrokeIdRef.current = "";
    }
    setActiveStrokeId("");
    setLassoPoints([]);
    selectionDragRef.current = null;
    resizeRef.current = null;
    // A third finger joining (often a palm) leaves the first two in charge.
    if (!panTouchRef.current) holdPage(fingersOf(event.touches).slice(0, 2));
  };

  /** Take hold of the page with these two fingers. */
  const holdPage = (pair: { identifier: number; clientX: number; clientY: number }[]) => {
    const center = touchCenter(pair);
    const distance = touchDistance(pair);
    panTouchRef.current = { ids: [pair[0].identifier, pair[1].identifier], ...center, distance };
    const stage = stageRef.current;
    if (!stage || followLockedRef.current) return;
    // The first finger may already have the browser scrolling, which would
    // carry on under the pinch and fling the board to another page. Scrolling
    // from code still works while this is hidden.
    stage.style.overflowY = "hidden";
    const spot = pageSpotAt(center.x, center.y);
    pinchHoldRef.current = spot ? { ...spot, zooming: false, distance, zoom: zoomRef.current } : null;
  };

  const releasePage = () => {
    panTouchRef.current = null;
    if (stageRef.current) stageRef.current.style.overflowY = "";
    if (!pinchHoldRef.current) return;
    pinchHoldRef.current = null;
    // The page number waited for the fingers to lift.
    window.requestAnimationFrame(() => {
      if (!pinchHoldRef.current) zoomAnchorRef.current = null;
      stageRef.current?.dispatchEvent(new Event("scroll"));
    });
  };

  const handleStageTouchMove = (event: TouchEvent<HTMLDivElement>) => {
    const fingers = fingersOf(event.touches);
    if (fingers.length < 2) {
      if (followLockedRef.current) event.preventDefault();
      return;
    }
    const previous = panTouchRef.current;
    if (!previous) return;
    const pair = previous.ids.flatMap((id) => fingers.filter((touch) => touch.identifier === id));
    if (pair.length < 2) return;
    event.preventDefault();
    const center = touchCenter(pair);
    const distance = touchDistance(pair);
    panTouchRef.current = { ids: previous.ids, ...center, distance };
    if (followLockedRef.current) {
      const stage = event.currentTarget.getBoundingClientRect();
      if (previous.distance > 0 && distance > 0) {
        zoomFollowView(distance / previous.distance, {
          x: center.x - stage.left,
          y: center.y - stage.top,
        });
      }
      panFollowView(previous.x - center.x, previous.y - center.y);
      return;
    }
    const hold = pinchHoldRef.current;
    const stage = stageRef.current;
    const element = hold ? pageElementsRef.current.get(hold.page) : undefined;
    if (!hold || !stage || !element) return;
    // Always place the held spot under the fingers, rather than adding up
    // small moves: a jump from anything else is put right on the next move.
    const rect = element.getBoundingClientRect();
    stage.scrollLeft += rect.left + hold.fx * rect.width - center.x;
    stage.scrollTop += rect.top + hold.fy * rect.height - center.y;
    // Fingers scrolling together never keep exactly the same distance apart.
    if (!hold.zooming && Math.abs(distance - hold.distance) > 10) {
      hold.zooming = true;
      hold.distance = distance;
    }
    if (hold.zooming && hold.distance > 0 && distance > 0) {
      const wanted = (hold.zoom * distance) / hold.distance;
      const next = Math.min(BOARD_MAX_ZOOM, Math.max(BOARD_MIN_ZOOM, Number(wanted.toFixed(3))));
      if (wanted > BOARD_MAX_ZOOM || wanted < BOARD_MIN_ZOOM) {
        // At the limit: turning back responds at once.
        hold.distance = distance;
        hold.zoom = next;
      }
      if (Math.abs(next - zoomRef.current) >= 0.001) {
        claimStudentView();
        zoomRef.current = next;
        setZoom(next);
      }
    }
    // The new size is laid out after this; the spot is put back then.
    zoomAnchorRef.current = { page: hold.page, fx: hold.fx, fy: hold.fy, ax: center.x, ay: center.y };
  };

  const handleStageTouchEnd = (event: TouchEvent<HTMLDivElement>) => {
    const fingers = fingersOf(event.touches);
    const held = panTouchRef.current;
    if (held && !held.ids.every((id) => fingers.some((touch) => touch.identifier === id))) {
      releasePage();
      // One of three fingers lifted: carry on with the two still down.
      if (fingers.length >= 2) holdPage(fingers.slice(0, 2));
    }
    if (fingers.length === 0) touchGestureRef.current = false;
  };

  const handleFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;

    if (/\.ppt$/i.test(file.name)) {
      setPdfError("Old .ppt files can't be opened. Save it as .pptx in PowerPoint or Keynote first.");
      return;
    }
    if (
      file.type !== "application/pdf" &&
      !file.name.toLowerCase().endsWith(".pdf") &&
      !isPowerPointFile(file.name)
    ) {
      setPdfError("Please choose a PDF or a PowerPoint (.pptx) file.");
      return;
    }

    void loadDocumentFile(file, true);
  };

  useEffect(() => {
    const handlePaste = async (event: ClipboardEvent) => {
      if (!canEdit) return;

      const imageItem = Array.from(event.clipboardData?.items ?? []).find(
        (item) => item.kind === "file" && item.type.startsWith("image/"),
      );
      const file = imageItem?.getAsFile();
      if (!file) return;

      event.preventDefault();
      const base64 = arrayBufferToBase64(await file.arrayBuffer());
      const source = `data:${file.type || "image/png"};base64,${base64}`;
      const imageElement = new window.Image();

      imageElement.onload = () => {
        const imageRatio = imageElement.naturalWidth / imageElement.naturalHeight;
        const pageRatio = paperSize.width / paperSize.height;
        const width = 0.36;
        const height = Math.min(
          0.48,
          width * (1 / imageRatio) * pageRatio,
        );
        const image: PageImage = {
          id: createImageId(),
          documentId: activeDocumentId,
          page: pageNumber,
          src: source,
          name: file.name || "pasted-image",
          x: (1 - width) / 2,
          y: (1 - height) / 2,
          width,
          height,
          author: roleRef.current,
        };
        const nextImages = [...images, image];
        pushHistory();
        setImages(nextImages);
        setSelectedIds([image.id]);
        setActiveTool("select");
        syncContextRef.current?.images.set(image.id, image);
        setNotice("Photo pasted onto the page. Press ⌘V to add another.");
      };
      imageElement.onerror = () => {
        setNotice("That clipboard image could not be added.");
      };
      imageElement.src = source;
    };

    window.addEventListener("paste", handlePaste);
    return () => window.removeEventListener("paste", handlePaste);
  }, [activeDocumentId, canEdit, images, pageNumber, paperSize.height, paperSize.width, pushHistory]);

  useEffect(() => {
    const searchParams = new URLSearchParams(window.location.search);
    const invitedRoom = searchParams.get("room")?.trim().toUpperCase();
    const invitedRole = searchParams.get("role");
    const storedCode = window.localStorage.getItem(SESSION_STORAGE_KEY);
    const nextCode =
      invitedRoom ||
      (invitedRole === "student"
        ? "------"
        : storedCode || createSessionCode());
    deviceIdRef.current = `device-${Math.random().toString(36).slice(2, 10)}`;
    const joinsAsSecondDevice =
      invitedRole === "tutor" && Boolean(invitedRoom) && searchParams.get("device") === "second";
    secondDeviceRef.current = joinsAsSecondDevice;
    const timer = window.setTimeout(() => {
      setSessionCode(nextCode);
      if (invitedRole === "student") setRole("student");
      if (joinsAsSecondDevice) setSecondDevice(true);
    }, 0);

    if (!invitedRoom && invitedRole !== "student" && !storedCode) {
      window.localStorage.setItem(SESSION_STORAGE_KEY, nextCode);
    }

    return () => window.clearTimeout(timer);
  }, []);

  useEffect(() => {
    if (sessionCode === "------") return;

    let cancelled = false;
    let context: SyncContext | null = null;

    const startPeerRoom = async () => {
      try {
        const YLib = await import("yjs");
        if (cancelled) return;

        const doc = new YLib.Doc();
        let previousPeerCount = 0;
        const syncMode = new URLSearchParams(window.location.search).get("sync");
        const providerPromise = createPeerSync(YLib, doc, {
          roomCode: sessionCode,
          useWebrtc: syncMode !== "browser",
          useBroadcast: syncMode !== "webrtc",
          onPeers: ({ peers, transport }) => handlePeers(peers, transport),
          onProblem: (message) => {
            if (!cancelled) setNotice(message);
          },
          onPresence: (presence, peerKey) => {
            if (cancelled) return;
            presenceSignal.set({
              ...presenceSignal.get(),
              [peerKey]: { ...presence, at: Date.now() },
            });
          },
          onPresenceGone: (peerKey) => {
            if (cancelled) return;
            const next = { ...presenceSignal.get() };
            delete next[peerKey];
            presenceSignal.set(next);
          },
          onFileProgress: (_fileId, progress) => {
            if (!cancelled) setIncomingProgress(progress);
          },
          getFile: (fileId) =>
            roleRef.current === "tutor"
              ? openDocumentsRef.current.find((document) => document.id === fileId)?.file ?? null
              : null,
          onFile: (fileId, blob) => {
            if (cancelled) return;
            const incoming = incomingPdfRef.current;
            const name = incoming?.documentId === fileId ? incoming.name : "shared.pdf";
            const file = new File([blob], name, { type: fileTypeFor(name) });
            debugLog("file arrived", file.size, "B; opening");
            void saveFile(`${name}:${file.size}`, file).catch(() => undefined);
            void loadDocumentFile(file, false, fileId);
          },
        });
        let resolvedSync: PeerSync | null = null;
        void providerPromise.then((sync) => {
          resolvedSync = sync;
        });
        const provider: PeerSync = {
          destroy: () => void providerPromise.then((sync) => sync.destroy()),
          sendPresence: (presence) =>
            resolvedSync?.sendPresence(
              presence.role === "tutor"
                ? { ...presence, device: secondDeviceRef.current ? "second" : "main" }
                : presence,
            ),
          resync: () => resolvedSync?.resync(),
          requestFile: (fileId) => {
            if (resolvedSync) resolvedSync.requestFile(fileId);
            else void providerPromise.then((sync) => sync.requestFile(fileId));
          },
        };
        const syncContext: SyncContext = {
          doc,
          provider,
          session: doc.getMap("session"),
          annotations: doc.getMap("annotations"),
          images: doc.getMap("images"),
          textBoxes: doc.getMap("text-boxes"),
          liveStrokes: doc.getMap("live-strokes"),
          pdfMeta: doc.getMap("pdf-meta"),
          paper: doc.getMap("paper"),
          pdfChunks: doc.getMap("pdf-chunks"),
        };
        context = syncContext;
        syncContextRef.current = syncContext;
        const undoManager = new YLib.UndoManager(
          [syncContext.annotations, syncContext.images, syncContext.textBoxes],
          // Steps are split by pushHistory, not by time.
          { captureTimeout: Number.MAX_SAFE_INTEGER },
        );
        undoManagerRef.current = undoManager;
        const countHistory = () =>
          setHistorySize({ undo: undoManager.undoStack.length, redo: undoManager.redoStack.length });
        undoManager.on("stack-item-added", countHistory);
        undoManager.on("stack-item-popped", countHistory);
        sharedSeededRef.current = false;
        setConnectionStatus("pairing");
        if (roleRef.current === "tutor") syncTutorViewport();

        const readAnnotations = () => {
          const next = Array.from(syncContext.annotations.values())
            .filter(
              (value): value is Annotation =>
                Boolean(value && typeof value === "object" && "id" in value),
            )
            .sort((left, right) => left.id.localeCompare(right.id));
          if (roleRef.current === "tutor" && !sharedSeededRef.current && (!secondDeviceRef.current || (next.length === 0 && annotationsRef.current.length > 0))) {
            // The main device keeps its saved board until it is merged into the room.
            return;
          }
          annotationsRef.current = next;
          setAnnotations(next);
        };

        const readImages = () => {
          const next = Array.from(syncContext.images.values())
            .filter(
              (value): value is PageImage =>
                Boolean(
                  value &&
                    typeof value === "object" &&
                    "id" in value &&
                    "src" in value &&
                    "page" in value,
                ),
            )
            .sort((left, right) => left.id.localeCompare(right.id));
          if (roleRef.current === "tutor" && !sharedSeededRef.current && (!secondDeviceRef.current || (next.length === 0 && imagesRef.current.length > 0))) {
            // The main device keeps its saved board until it is merged into the room.
            return;
          }
          imagesRef.current = next;
          setImages(next);
        };

        const readTextBoxes = () => {
          const next = Array.from(syncContext.textBoxes.values())
            .filter(
              (value): value is TextBox =>
                Boolean(
                  value &&
                    typeof value === "object" &&
                    "id" in value &&
                    "text" in value &&
                    "page" in value,
                ),
            )
            .sort((left, right) => left.id.localeCompare(right.id));
          if (roleRef.current === "tutor" && !sharedSeededRef.current && (!secondDeviceRef.current || (next.length === 0 && textBoxesRef.current.length > 0))) {
            // The main device keeps its saved board until it is merged into the room.
            return;
          }
          textBoxesRef.current = next;
          setTextBoxes(next);
        };

        const readLiveStrokes = () => {
          const next = Array.from(syncContext.liveStrokes.values())
            .filter(
              (value): value is Annotation =>
                Boolean(
                  value &&
                    typeof value === "object" &&
                    "id" in value &&
                    "page" in value &&
                    "points" in value,
                ),
            )
            .sort((left, right) => left.id.localeCompare(right.id));
          liveSignal.set(next);
        };

        const readPaper = () => {
          const next: Record<string, PaperMeta> = {};
          syncContext.paper.forEach((value, key) => {
            if (!value || typeof value !== "object") return;
            const meta = value as Partial<PaperMeta>;
            next[key] = {
              style: (["plain", "lined", "grid", "graph"] as const).includes(meta.style as PaperStyle)
                ? (meta.style as PaperStyle)
                : "plain",
              pages: Math.max(1, Math.min(50, Number(meta.pages) || 1)),
              ...(Array.isArray(meta.removed) && meta.removed.length > 0
                ? { removed: meta.removed.filter((page) => Number.isInteger(page)) }
                : {}),
            };
          });
          if (
            roleRef.current === "tutor" &&
            !sharedSeededRef.current &&
            (!secondDeviceRef.current ||
              (Object.keys(next).length === 0 && Object.keys(paperMetaRef.current).length > 0))
          ) {
            return;
          }
          // A page deleted on another device must not move the page being read here.
          const openId = activeDocumentIdRef.current;
          const stage = stageRef.current;
          if (
            stage &&
            stage.scrollTop > 0 &&
            !followLockedRef.current &&
            !zoomAnchorRef.current &&
            String(next[openId]?.removed ?? "") !== String(paperMetaRef.current[openId]?.removed ?? "")
          ) {
            const view = stage.getBoundingClientRect();
            const ax = view.left + view.width / 2;
            const spot = pageSpotAt(ax, view.top);
            if (spot) zoomAnchorRef.current = { ...spot, ax, ay: view.top };
          }
          paperMetaRef.current = next;
          setPaperMeta(next);
        };

        /** Merge the shared tab list into this tutor device's tabs. */
        const adoptTutorTabs = (value: unknown) => {
          if (!Array.isArray(value)) return;
          const tabs = readSharedTabs(value);
          const remoteIds = new Set(tabs.map((tab) => tab.id));
          const previousRemote = remoteTabIdsRef.current;
          remoteTabIdsRef.current = remoteIds;
          const current = openDocumentsRef.current;
          const closedShared = syncContext.session.get("closedDocuments");
          const closedElsewhere = new Set<unknown>(Array.isArray(closedShared) ? closedShared : []);
          const next: OpenDocument[] = [];
          for (const tab of tabs) {
            if (closedDocumentIdsRef.current.has(tab.id)) continue;
            const known = current.find((document) => document.id === tab.id);
            if (known) next.push(known.name === tab.name ? known : { ...known, name: tab.name });
            else if (tab.kind === "blank" || tab.kind === "sample") {
              next.push({ id: tab.id, kind: tab.kind, name: tab.name, pageCount: 1 });
            }
          }
          for (const document of current) {
            if (remoteIds.has(document.id)) continue;
            // Closed on the other device, or (joining as a second device) this one's placeholder.
            // A tab merely missing from the list is kept: a device that has just
            // refreshed shares its list before its saved tabs are back.
            const removedElsewhere = previousRemote
              ? closedElsewhere.has(document.id)
              : secondDeviceRef.current;
            if (!removedElsewhere) next.push(document);
          }
          const unchanged =
            next.length === current.length && next.every((document, index) => document === current[index]);
          if (unchanged || next.length === 0) return;
          openDocumentsRef.current = next;
          setOpenDocuments(next);
        };

        const readSession = (event?: Y.YMapEvent<unknown>) => {
          // Tutor viewport writes are already reflected locally. Re-reading one
          // here also runs the page restoration path, snapping scroll to page start.
          if (roleRef.current === "tutor" && event?.transaction.local) return;

          const sharedViewMode: StudentViewMode =
            syncContext.session.get("viewMode") === "free" ? "free" : "follow";
          const sharedCanEdit = syncContext.session.get("studentCanEdit") !== false;
          studentViewModeRef.current = sharedViewMode;
          studentCanEditRef.current = sharedCanEdit;
          setStudentViewMode(sharedViewMode);
          setStudentCanEdit(sharedCanEdit);
          const sharedBuild = syncContext.session.get("build");
          if (typeof sharedBuild === "string" && sharedBuild !== BUILD_ID && BUILD_ID !== "dev") {
            // Someone here is on a different version: see whether this page is the old one.
            checkForUpdateRef.current();
          }
          const mirrored = syncContext.session.get("mirrorTutors") === true;
          setFollowDevice(syncContext.session.get("followDevice") === "second" ? "second" : "main");
          setMirrorTutors(mirrored);
          setSecondDeviceJoined(syncContext.session.get("secondDeviceJoined") === true);
          if (roleRef.current === "tutor" && secondDeviceRef.current && syncContext.session.get("secondDeviceJoined") !== true) {
            syncContext.session.set("secondDeviceJoined", true);
          }

          // Another tutor device changed something (or this one just joined
          // as a second device): take its tabs, document and slide.
          if (roleRef.current === "tutor" && (event || secondDeviceRef.current)) {
            const keys = event?.keysChanged ?? new Set(["documents", "documentId", "page", "slideStep", "view"]);
            // A change of who leads: the new leader puts its view in place.
            if (
              (keys.has("followDevice") || keys.has("mirrorTutors") || keys.has("leader")) &&
              leadsStudentView()
            ) {
              window.requestAnimationFrame(() => syncTutorViewport());
            }
            // Mirrored and not the device in use: show what the other device shows.
            const mirrorView =
              mirrored && !leadsStudentView() && (keys.has("view") || keys.has("tutorZoom") || keys.has("leader"))
                ? readFollowView(syncContext.session.get("view"))
                : null;
            const applyMirror = () => {
              if (!mirrorView) return;
              const leaderZoom = Number(syncContext.session.get("tutorZoom"));
              applyMirrorViewRef.current(mirrorView, Number.isFinite(leaderZoom) ? leaderZoom : 1);
            };
            if (keys.has("documents")) adoptTutorTabs(syncContext.session.get("documents"));
            const sharedId = String(syncContext.session.get("documentId") ?? "");
            if (keys.has("documentId") && sharedId && sharedId !== activeDocumentIdRef.current) {
              const known = openDocumentsRef.current.find((document) => document.id === sharedId);
              // A file still on its way opens when it arrives (readPdf).
              if (known && (known.kind === "blank" || known.kind === "sample" || known.file)) {
                activateDocumentRef.current?.(sharedId, true, true);
              }
              if (mirrored && !leadsStudentView()) {
                // Once the switched-to document is laid out, match the other device.
                window.setTimeout(() => {
                  const view = readFollowView(syncContext.session.get("view"));
                  const leaderZoom = Number(syncContext.session.get("tutorZoom"));
                  if (view) applyMirrorViewRef.current(view, Number.isFinite(leaderZoom) ? leaderZoom : 1);
                }, 400);
              }
              return;
            }
            if (
              syncContext.session.get("documentKind") === "slides" &&
              sharedId === activeDocumentIdRef.current &&
              (keys.has("page") || keys.has("slideStep"))
            ) {
              const sharedPage = Number(syncContext.session.get("page"));
              const sharedStep = Number(syncContext.session.get("slideStep"));
              if (Number.isInteger(sharedPage) && sharedPage >= 1 && sharedPage <= pageCountRef.current) {
                setPageNumber(sharedPage);
              }
              const step = Number.isFinite(sharedStep) ? sharedStep : 0;
              slideStepRef.current = step;
              setSlideStep(step);
              window.requestAnimationFrame(applyMirror);
            } else {
              applyMirror();
            }
            return;
          }

          if (roleRef.current === "student") {
            const sharedView = readFollowView(syncContext.session.get("view"));
            const previousView = followViewRef.current;
            if (
              sharedView &&
              (!previousView ||
                previousView.documentId !== sharedView.documentId ||
                previousView.page !== sharedView.page)
            ) {
              // A new page or document: start from the tutor's view again.
              setFollowZoom(1);
              setFollowPan({ x: 0, y: 0 });
            }
            followViewRef.current = sharedView;
            setFollowView(sharedView);
          }

          const sharedTabs = syncContext.session.get("documents");
          if (roleRef.current === "student" && Array.isArray(sharedTabs)) {
            const tabs = sharedTabs.filter(
              (tab): tab is { id: string; kind: DocumentKind; name: string } =>
                Boolean(tab && typeof tab.id === "string" && typeof tab.name === "string"),
            );
            setOpenDocuments((documents) => {
              // Keep loaded PDFs; drop tabs the tutor closed; follow the tutor's order and names.
              const next = tabs
                .map((tab) => {
                  const known = documents.find((document) => document.id === tab.id);
                  if (known) return { ...known, name: tab.name };
                  if (tab.kind === "pdf" || tab.kind === "slides") return null; // Appears once its file arrives.
                  return { id: tab.id, kind: tab.kind, name: tab.name, pageCount: 1 } as OpenDocument;
                })
                .filter((document): document is OpenDocument => document !== null);
              const unchanged =
                next.length === documents.length &&
                next.every((document, index) => document === documents[index] || (
                  document.id === documents[index].id && document.name === documents[index].name
                ));
              if (unchanged || next.length === 0) return documents;
              openDocumentsRef.current = next;
              return next;
            });
          }

          const sharedDocumentKind = syncContext.session.get("documentKind");
          const sharedDocumentId = String(
            syncContext.session.get("documentId") ?? "sample",
          );
          if (roleRef.current === "student") {
            setAwaitingPdf(
              (sharedDocumentKind === "pdf" || sharedDocumentKind === "slides") &&
                !openDocumentsRef.current.some(
                  (document) => document.id === sharedDocumentId && (document.document || document.deck),
                ),
            );
          }
          if (
            roleRef.current === "student" &&
            (sharedDocumentKind === "blank" || sharedDocumentKind === "sample")
          ) {
            setActiveDocumentId(sharedDocumentId);
            const nextKind = sharedDocumentKind === "blank" ? "blank" : "sample";
            const nextName = nextKind === "blank" ? "Untitled notes" : "Sample tutoring worksheet";
            setDocumentKind(nextKind);
            setDocumentName(nextName);
            setPdfFile(null);
            pdfFileRef.current = null;
            pdfDocumentRef.current = null;
            pageCountRef.current = 1;
            setPageCount(1);
            setPageNumber(1);
            setPaperSize(DEFAULT_PAPER);
            const sharedDocument: OpenDocument = {
              id: sharedDocumentId,
              kind: nextKind,
              name: nextName,
              pageCount: 1,
            };
            setOpenDocuments((documents) => {
              const next = documents.some((document) => document.id === sharedDocumentId)
                ? documents.map((document) => document.id === sharedDocumentId ? sharedDocument : document)
                : [...documents, sharedDocument];
              openDocumentsRef.current = next;
              return next;
            });
          }

          if (roleRef.current === "student" && sharedDocumentKind === "slides") {
            const sharedDocument = openDocumentsRef.current.find(
              (document) => document.id === sharedDocumentId,
            );
            if (sharedDocument?.deck && activeDocumentIdRef.current !== sharedDocumentId) {
              const sharedPage = Number(syncContext.session.get("page"));
              const sharedStep = Number(syncContext.session.get("slideStep"));
              showSlidesDocument(
                sharedDocument,
                Number.isInteger(sharedPage) ? sharedPage : 1,
                Number.isFinite(sharedStep) ? sharedStep : 0,
              );
            }
          }

          if (roleRef.current === "student" && sharedDocumentKind === "pdf") {
            const sharedDocument = openDocumentsRef.current.find(
              (document) => document.id === sharedDocumentId,
            );
            if (
              sharedDocument?.kind === "pdf" &&
              sharedDocument.document &&
              activeDocumentIdRef.current !== sharedDocumentId
            ) {
              setActiveDocumentId(sharedDocumentId);
              setDocumentKind("pdf");
              setDocumentName(sharedDocument.name);
              setPdfFile(sharedDocument.file ?? null);
              pdfFileRef.current = sharedDocument.file ?? null;
              pdfDocumentRef.current = sharedDocument.document;
              pageCountRef.current = sharedDocument.pageCount;
              setPageCount(sharedDocument.pageCount);
              setPdfPagePreviews(pagePreviewCacheRef.current.get(sharedDocumentId) ?? []);
              setSelectedIds([]);
              clearHistory();
              void renderPdfPage(sharedDocument.document, 1);
              void renderPdfPages(sharedDocument.document, sharedDocumentId);
            }
          }

          const summon = syncContext.session.get("summon") as
            | { page?: number; nonce?: number }
            | undefined;
          if (
            roleRef.current === "student" &&
            summon &&
            typeof summon.nonce === "number" &&
            typeof summon.page === "number"
          ) {
            const isNew =
              lastSummonRef.current !== null && lastSummonRef.current !== summon.nonce;
            lastSummonRef.current = summon.nonce;
            if (isNew && summon.page >= 1 && summon.page <= pageCountRef.current) {
              const summonedPage = summon.page;
              setPageNumber(summonedPage);
              window.requestAnimationFrame(() => {
                pageElementsRef.current.get(summonedPage)?.scrollIntoView({
                  behavior: "smooth",
                  block: "start",
                });
              });
              if (pdfDocumentRef.current) {
                void renderPdfPage(pdfDocumentRef.current, summonedPage);
              }
              setNotice(`Your tutor brought you to page ${summonedPage}.`);
            }
          } else if (roleRef.current === "student" && lastSummonRef.current === null) {
            lastSummonRef.current = 0;
          }

          if (
            roleRef.current === "student" &&
            sharedViewMode === "free"
          ) {
            return;
          }

          const sharedPage = Number(syncContext.session.get("page"));
          if (
            Number.isInteger(sharedPage) &&
            sharedPage >= 1 &&
            sharedPage <= pageCountRef.current
          ) {
            setPageNumber(sharedPage);
            if (roleRef.current === "student") {
              const sharedStep = Number(syncContext.session.get("slideStep"));
              const step = Number.isFinite(sharedStep) ? sharedStep : 0;
              if (slideStepRef.current !== step) {
                slideStepRef.current = step;
                setSlideStep(step);
              }
            }
                  if (roleRef.current !== "student" || sharedViewMode !== "follow") {
              window.requestAnimationFrame(() => {
                pageElementsRef.current.get(sharedPage)?.scrollIntoView({
                  behavior: "auto",
                  block: "start",
                });
              });
            }
            if (pdfDocumentRef.current) {
              void renderPdfPage(pdfDocumentRef.current, sharedPage);
            }
          }
        };

        const readPdf = () => {
          const documentId = syncContext.pdfMeta.get("documentId");
          // A tutor device fetches files its other device opened, like the student does.
          if (roleRef.current === "tutor" && typeof documentId === "string") {
            if (closedDocumentIdsRef.current.has(documentId)) return;
            if (openDocumentsRef.current.some((document) => document.id === documentId && document.file)) return;
          }
          const name = String(syncContext.pdfMeta.get("name") ?? "shared.pdf");
          const size = Number(syncContext.pdfMeta.get("size"));
          if (typeof documentId !== "string" || !Number.isFinite(size)) return;
          const signature = `${documentId}:${name}:${size}`;
          if (receivedPdfRef.current === signature) return;
          receivedPdfRef.current = signature;
          debugLog("tutor shared", name, size, "B as", documentId.slice(-8));
          incomingPdfRef.current = { documentId, name, size };
          setIncomingIsSlides(isPowerPointFile(name));
          const known = openDocumentsRef.current.find(
            (document) => document.id === documentId && (document.document || document.deck),
          );
          if (known) {
            debugLog("already have this PDF");
            return; // Already here; readSession switches to it.
          }
          // Saved from an earlier lesson? Open it without downloading again.
          // (`?nocache` skips this, for testing transfers between two tabs.)
          const skipSaved = new URLSearchParams(window.location.search).has("nocache");
          // Never wait long on local storage (it can hang in some Safari versions).
          const saved = skipSaved
            ? Promise.resolve(undefined)
            : Promise.race([
                loadFile(`${name}:${size}`),
                new Promise<undefined>((resolve) => window.setTimeout(() => resolve(undefined), 1500)),
              ]);
          void saved
            .catch(() => undefined)
            .then((saved) => {
              if (cancelled || incomingPdfRef.current?.documentId !== documentId) return;
              if (saved) {
                debugLog("opening saved copy");
                void loadDocumentFile(new File([saved], name, { type: fileTypeFor(name) }), false, documentId);
              } else {
                debugLog("asking tutor for the PDF");
                syncContext.provider.requestFile(documentId);
              }
            });
        };

        function handlePeers(totalPeers: number, transport: PeerTransport) {
          if (cancelled) return;
          peerCountRef.current = totalPeers;
          setPeerCount(totalPeers);
          setPeerTransport(transport);
          setConnectionStatus(totalPeers > 0 ? "connected" : "pairing");
          if (totalPeers > 0 && previousPeerCount === 0) {
            setNotice(
              roleRef.current === "tutor"
                ? "Student connected. Changes are syncing live."
                : "Connected to your tutor. Changes are syncing live.",
            );
          } else if (totalPeers === 0 && previousPeerCount > 0) {
            setNotice(
              roleRef.current === "tutor"
                ? "Student disconnected. Your board is still saved here."
                : "Lost the connection to your tutor. Reconnecting…",
            );
          }
          previousPeerCount = totalPeers;
        }

        if (roleRef.current === "tutor" && BUILD_ID !== "dev") syncContext.session.set("build", BUILD_ID);
        if (roleRef.current === "tutor" && !secondDeviceRef.current) {
          // A fresh start: the student follows this device until told otherwise.
          syncContext.session.set("leader", deviceIdRef.current);
          syncContext.session.set("followDevice", "main");
          syncContext.session.set("mirrorTutors", false);
          syncContext.session.set("secondDeviceJoined", false);
          if (!syncContext.session.has("viewMode")) {
            syncContext.session.set("viewMode", "follow");
          }
          if (!syncContext.session.has("studentCanEdit")) {
            syncContext.session.set("studentCanEdit", true);
          }
        }

        syncContext.annotations.observe(readAnnotations);
        syncContext.images.observe(readImages);
        syncContext.textBoxes.observe(readTextBoxes);
        syncContext.liveStrokes.observe(readLiveStrokes);
        syncContext.paper.observe(readPaper);
        syncContext.session.observe(readSession);
        syncContext.pdfMeta.observe(readPdf);
        readAnnotations();
        readImages();
        readTextBoxes();
        readBoardRef.current = () => {
          readAnnotations();
          readImages();
          readTextBoxes();
          readPaper();
        };
        readLiveStrokes();
        readPaper();
        readSession();
        readPdf();
        if (roleRef.current === "tutor" && !secondDeviceRef.current) {
          const initialDocument = openDocumentsRef.current.find(
            (document) => document.id === activeDocumentIdRef.current,
          ) ?? openDocumentsRef.current[0];
          if (!syncContext.session.has("documentKind")) {
            syncContext.session.set("documentKind", initialDocument?.kind ?? "blank");
          }
          if (!syncContext.session.has("documentId")) {
            syncContext.session.set("documentId", initialDocument?.id ?? "");
          }
        }
        if (pendingPdfRef.current && pendingPdfIdRef.current) {
          void publishPdf(pendingPdfRef.current, pendingPdfIdRef.current);
        } else if (pendingBlankDocumentRef.current && roleRef.current === "tutor" && !secondDeviceRef.current) {
          syncContext.session.set("documentId", pendingBlankDocumentRef.current);
          syncContext.session.set("documentKind", "blank");
        }
        setSyncGeneration((generation) => generation + 1);
      } catch {
        if (!cancelled) {
          setConnectionStatus("offline");
          setNotice("Peer pairing is unavailable right now. The local board still works.");
        }
      }
    };

    void startPeerRoom();

    return () => {
      cancelled = true;
      if (context) {
        context.provider.destroy();
        context.doc.destroy();
        if (syncContextRef.current === context) syncContextRef.current = null;
      }
    };
  }, [clearHistory, leadsStudentView, liveSignal, loadDocumentFile, pageSpotAt, presenceSignal, publishPdf, renderPdfPage, renderPdfPages, sessionCode, showSlidesDocument, syncTutorViewport]);

  // The page number is the page taking up most of the visible board. Pages
  // are often taller than the screen, so this measures on every scroll
  // rather than waiting for a page to cross a fixed share of the view.
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    let frame: number | null = null;
    const measure = () => {
      frame = null;
      // A following student's page comes from the tutor.
      // Nor does it change under two fingers: the page settles when they lift.
      if (followLockedRef.current || currentStrokeRef.current.length > 0 || pinchHoldRef.current) return;
      const view = stage.getBoundingClientRect();
      let best = 0;
      let bestShown = 0;
      let currentWhole = false;
      pageElementsRef.current.forEach((element, page) => {
        const rect = element.getBoundingClientRect();
        const shown = Math.min(rect.bottom, view.bottom) - Math.max(rect.top, view.top);
        // With several short pages on screen, stay on the one chosen while all of it shows.
        if (page === pageNumberRef.current && rect.height > 0 && shown >= rect.height - 2) currentWhole = true;
        if (shown > bestShown + 1) {
          best = page;
          bestShown = shown;
        }
      });
      if (!best || currentWhole || best === pageNumberRef.current) return;
      pageNumberRef.current = best;
      setPageNumber(best);
      activePointerPageRef.current = best;
      setSelectedIds([]);
      if (roleRef.current === "tutor" && leadsStudentView()) {
        syncContextRef.current?.session.set("page", best);
      }
    };
    const schedule = () => {
      if (frame === null) frame = window.requestAnimationFrame(measure);
    };
    schedule();
    stage.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule);
    return () => {
      stage.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
      if (frame !== null) window.cancelAnimationFrame(frame);
    };
  }, [activeDocumentId, documentKind, leadsStudentView, pdfPagePreviews.length, removedKey, zoom]);

  // The page showing was deleted on another device: move to its neighbour.
  useEffect(() => {
    const removed = removedKey ? removedKey.split(",").map(Number) : [];
    if (!removed.includes(pageNumber)) return;
    const count = effectivePageCount;
    const neighbour = nextShownPage(pageNumber, 1, count, removed) ?? nextShownPage(pageNumber, -1, count, removed);
    if (!neighbour) return;
    const frame = window.requestAnimationFrame(() => setPageNumber(neighbour));
    return () => window.cancelAnimationFrame(frame);
  }, [effectivePageCount, pageNumber, removedKey]);

  const sendPresence = (update: Partial<Presence>, immediate = false) => {
    const previous = lastPresenceRef.current;
    const next: Presence = {
      role: roleRef.current,
      documentId: activeDocumentIdRef.current,
      page: previous?.page ?? 1,
      x: previous?.x ?? 0,
      y: previous?.y ?? 0,
      visible: previous?.visible ?? false,
      editingTextId: previous?.editingTextId ?? null,
      ...update,
    };
    lastPresenceRef.current = next;
    if (immediate) {
      if (presenceTimerRef.current !== null) {
        window.clearTimeout(presenceTimerRef.current);
        presenceTimerRef.current = null;
      }
      syncContextRef.current?.provider.sendPresence(next);
      return;
    }
    // About 20 updates a second is smooth enough and keeps traffic small.
    if (presenceTimerRef.current !== null) return;
    presenceTimerRef.current = window.setTimeout(() => {
      presenceTimerRef.current = null;
      if (lastPresenceRef.current) {
        syncContextRef.current?.provider.sendPresence(lastPresenceRef.current);
      }
    }, 50);
  };

  // Let the others know who is here (student, main or second tutor device),
  // even while nobody moves a pointer.
  useEffect(() => {
    const timer = window.setInterval(() => {
      const presence: Presence = lastPresenceRef.current ?? {
        role: roleRef.current,
        documentId: activeDocumentIdRef.current,
        page: 1,
        x: 0,
        y: 0,
        visible: false,
        editingTextId: null,
      };
      syncContextRef.current?.provider.sendPresence({ ...presence, role: roleRef.current });
    }, 3000);
    return () => window.clearInterval(timer);
  }, []);

  const handlePagePointerMove = (event: PointerEvent<HTMLElement>, page: number) => {
    if (event.pointerType === "touch") return;
    const bounds = event.currentTarget.getBoundingClientRect();
    sendPresence({
      page,
      x: clamp((event.clientX - bounds.left) / bounds.width),
      y: clamp((event.clientY - bounds.top) / bounds.height),
      visible: true,
    });
  };

  const pointFromClient = (
    event: Pick<PointerEvent<SVGElement>, "clientX" | "clientY">,
    element: SVGSVGElement,
  ) => {
    const bounds = element.getBoundingClientRect();
    return {
      x: clamp((event.clientX - bounds.left) / bounds.width),
      y: clamp((event.clientY - bounds.top) / bounds.height),
    };
  };

  const pointFromEvent = (event: PointerEvent<SVGSVGElement>) =>
    pointFromClient(event, event.currentTarget);

  const pointDistance = (left: Point, right: Point) =>
    Math.hypot(left.x - right.x, left.y - right.y);

  const selectedObjectAt = (point: Point, targetPage = pageNumber) => {
    const image = [...images]
      .reverse()
      .find(
        (candidate) =>
          candidate.documentId === activeDocumentId &&
          candidate.page === targetPage &&
          point.x >= candidate.x &&
          point.x <= candidate.x + candidate.width &&
          point.y >= candidate.y &&
          point.y <= candidate.y + candidate.height,
      );
    if (image) return image.id;

    const textBox = [...textBoxes]
      .reverse()
      .find(
        (candidate) =>
          candidate.documentId === activeDocumentId &&
          candidate.page === targetPage &&
          point.x >= candidate.x &&
          point.x <= candidate.x + candidate.width &&
          point.y >= candidate.y &&
          point.y <= candidate.y + candidate.height,
      );
    if (textBox) return textBox.id;

    const annotation = [...annotations]
      .reverse()
      .find(
        (candidate) =>
          candidate.documentId === activeDocumentId &&
          candidate.page === targetPage &&
          getAnnotationSegments(candidate).some((segment) =>
            segment.some((candidatePoint) => pointDistance(candidatePoint, point) < 0.035),
          ),
      );
    return annotation?.id ?? null;
  };

  const translateAnnotation = (annotation: Annotation, delta: Point): Annotation => ({
    ...annotation,
    points: annotation.points.map((point) => ({
      x: clamp(point.x + delta.x),
      y: clamp(point.y + delta.y),
    })),
    segments: annotation.segments?.map((segment) =>
      segment.map((point) => ({
        x: clamp(point.x + delta.x),
        y: clamp(point.y + delta.y),
      })),
    ),
  });

  const getSelectionBounds = (targetPage: number): SelectionBounds | null => {
    if (selectedIds.length === 0) return null;
    const selectedAnnotations = annotations.filter(
      (annotation) =>
        annotation.documentId === activeDocumentId &&
        annotation.page === targetPage &&
        selectedIds.includes(annotation.id),
    );
    const selectedImages = images.filter(
      (image) =>
        image.documentId === activeDocumentId &&
        image.page === targetPage &&
        selectedIds.includes(image.id),
    );
    const selectedTextBoxes = textBoxes.filter(
      (textBox) =>
        textBox.documentId === activeDocumentId &&
        textBox.page === targetPage &&
        selectedIds.includes(textBox.id),
    );
    const points = selectedAnnotations.flatMap((annotation) =>
      getAnnotationSegments(annotation).flat(),
    );
    const minX = Math.min(
      ...points.map((point) => point.x),
      ...selectedImages.map((image) => image.x),
      ...selectedImages.map((image) => image.x + image.width),
      ...selectedTextBoxes.map((textBox) => textBox.x),
      ...selectedTextBoxes.map((textBox) => textBox.x + textBox.width),
    );
    const minY = Math.min(
      ...points.map((point) => point.y),
      ...selectedImages.map((image) => image.y),
      ...selectedImages.map((image) => image.y + image.height),
      ...selectedTextBoxes.map((textBox) => textBox.y),
      ...selectedTextBoxes.map((textBox) => textBox.y + textBox.height),
    );
    const maxX = Math.max(
      ...points.map((point) => point.x),
      ...selectedImages.map((image) => image.x),
      ...selectedImages.map((image) => image.x + image.width),
      ...selectedTextBoxes.map((textBox) => textBox.x),
      ...selectedTextBoxes.map((textBox) => textBox.x + textBox.width),
    );
    const maxY = Math.max(
      ...points.map((point) => point.y),
      ...selectedImages.map((image) => image.y),
      ...selectedImages.map((image) => image.y + image.height),
      ...selectedTextBoxes.map((textBox) => textBox.y),
      ...selectedTextBoxes.map((textBox) => textBox.y + textBox.height),
    );
    if (!Number.isFinite(minX) || !Number.isFinite(minY)) return null;
    const x = Math.max(0, minX - 0.02);
    const y = Math.max(0, minY - 0.02);
    const right = Math.min(1, Math.max(maxX + 0.02, x + 0.04));
    const bottom = Math.min(1, Math.max(maxY + 0.02, y + 0.04));
    return { x, y, width: right - x, height: bottom - y };
  };

  const resizeAnnotation = (
    annotation: Annotation,
    bounds: SelectionBounds,
    scaleX: number,
    scaleY: number,
  ): Annotation => ({
    ...annotation,
    points: annotation.points.map((point) => ({
      x: clamp(bounds.x + (point.x - bounds.x) * scaleX),
      y: clamp(bounds.y + (point.y - bounds.y) * scaleY),
    })),
    segments: annotation.segments?.map((segment) =>
      segment.map((point) => ({
        x: clamp(bounds.x + (point.x - bounds.x) * scaleX),
        y: clamp(bounds.y + (point.y - bounds.y) * scaleY),
      })),
    ),
  });

  const resizeImages = (
    image: PageImage,
    bounds: SelectionBounds,
    scaleX: number,
    scaleY: number,
  ): PageImage => ({
    ...image,
    x: clamp(bounds.x + (image.x - bounds.x) * scaleX),
    y: clamp(bounds.y + (image.y - bounds.y) * scaleY),
    width: Math.max(0.02, Math.min(1, image.width * scaleX)),
    height: Math.max(0.02, Math.min(1, image.height * scaleY)),
  });

  const translateTextBox = (textBox: TextBox, delta: Point): TextBox => ({
    ...textBox,
    x: clamp(textBox.x + delta.x),
    y: clamp(textBox.y + delta.y),
  });

  const resizeTextBox = (
    textBox: TextBox,
    bounds: SelectionBounds,
    scaleX: number,
    scaleY: number,
  ): TextBox => ({
    ...textBox,
    x: clamp(bounds.x + (textBox.x - bounds.x) * scaleX),
    y: clamp(bounds.y + (textBox.y - bounds.y) * scaleY),
    width: Math.max(0.08, Math.min(1, textBox.width * scaleX)),
    height: Math.max(0.05, Math.min(1, textBox.height * scaleY)),
    fontSize: Math.max(0.012, Math.min(0.08, textBox.fontSize * Math.max(scaleX, scaleY))),
  });

  const handleResizeStart = (
    event: PointerEvent<SVGGElement>,
    targetPage: number,
  ) => {
    if (!canEdit || selectedIds.length === 0) return;
    event.stopPropagation();
    event.currentTarget.setPointerCapture(event.pointerId);
    const svg = event.currentTarget.closest("svg");
    if (!(svg instanceof SVGSVGElement)) return;
    const bounds = getSelectionBounds(targetPage);
    if (!bounds) return;
    const point = pointFromClient(event, svg);
    gestureSnapshotRef.current = takeSnapshot();
    resizeRef.current = {
      start: point,
      current: point,
      bounds,
      annotations: annotations.filter(
        (annotation) =>
          annotation.documentId === activeDocumentId &&
          annotation.page === targetPage &&
          selectedIds.includes(annotation.id),
      ),
      images: images.filter(
        (image) =>
          image.documentId === activeDocumentId &&
          image.page === targetPage &&
          selectedIds.includes(image.id),
      ),
      textBoxes: textBoxes.filter(
        (textBox) =>
          textBox.documentId === activeDocumentId &&
          textBox.page === targetPage &&
          selectedIds.includes(textBox.id),
      ),
    };
  };

  // The other devices get the stroke in progress about 20 times a second, and
  // less often as it grows: each send carries the whole stroke, and sending it
  // on every pen sample (up to 240 a second) swamped the connection.
  const queueLive = (stroke: Annotation) => {
    const queue = liveQueueRef.current;
    queue.stroke = stroke;
    if (queue.timer !== null) return;
    const send = () => {
      queue.timer = null;
      const next = queue.stroke;
      queue.stroke = null;
      // Finished or cancelled meanwhile.
      if (!next || next.id !== liveStrokeIdRef.current) return;
      queue.sentAt = Date.now();
      syncContextRef.current?.liveStrokes.set(next.id, {
        ...next,
        points: compactPoints(next.points),
        ...(next.segments ? { segments: next.segments.map(compactPoints) } : {}),
      });
    };
    const size = stroke.segments ? stroke.segments.reduce((sum, segment) => sum + segment.length, 0) : stroke.points.length;
    const wait = liveDelay(queue.sentAt, size);
    if (wait <= 0) send();
    else queue.timer = window.setTimeout(send, wait);
  };

  const updateLiveStroke = (points: Point[], strokePage = activePointerPageRef.current) => {
    const liveId = liveStrokeIdRef.current;
    if (!liveId) return;
    const liveStroke: Annotation = {
      id: liveId,
      documentId: activeDocumentId,
      page: strokePage,
      points,
      color: inkColor,
      width: activeTool === "highlighter" ? highlighterWidth : inkWidth,
      opacity: activeTool === "highlighter" ? 0.28 : 0.92,
      author: role,
    };
    queueLive(liveStroke);
  };

  const laserAnnotation = (
    id: string,
    points: Point[],
    page: number,
    mode: LaserMode,
    documentId = activeDocumentId,
  ): Annotation => ({
    id,
    documentId,
    page,
    points,
    color: "#ff3b4f",
    width: 0.006,
    opacity: 1,
    author: role,
    kind: "laser",
    laserMode: mode,
  });

  const updateLiveLaser = (points: Point[], laserPage = activePointerPageRef.current) => {
    const liveId = liveStrokeIdRef.current;
    if (!liveId) return;
    queueLive(laserAnnotation(liveId, points, laserPage, laserMode));
  };

  /** Fades every held laser trail at once, then removes them. */
  const fadeHeldLasers = () => {
    const held = heldLaserRef.current;
    heldLaserRef.current = [];
    laserTimeoutRef.current = null;
    if (held.length === 0) return;
    held.forEach((stroke) =>
      syncContextRef.current?.liveStrokes.set(stroke.id, { ...stroke, laserFadeUntil: 1 } satisfies Annotation),
    );
    window.setTimeout(() => {
      held.forEach((stroke) => syncContextRef.current?.liveStrokes.delete(stroke.id));
    }, LASER_FADE_MS);
  };

  const scheduleLaserFade = (delay: number) => {
    if (laserTimeoutRef.current !== null) window.clearTimeout(laserTimeoutRef.current);
    laserTimeoutRef.current = window.setTimeout(fadeHeldLasers, delay);
  };

  /** A new laser stroke keeps the earlier ones up, as in GoodNotes. */
  const holdLasers = () => {
    if (laserTimeoutRef.current === null) return;
    window.clearTimeout(laserTimeoutRef.current);
    laserTimeoutRef.current = null;
  };

  const finishLaser = () => {
    const liveId = liveStrokeIdRef.current;
    const points = activeLaserRef.current?.points ?? currentStrokeRef.current;
    const laser = activeLaserRef.current;
    currentStrokeRef.current = [];
    liveStrokeIdRef.current = "";
    activeLaserRef.current = null;
    setActiveLaser(null);
    setActiveStrokeId("");
    if (!liveId) return;
    const mode = laser?.mode ?? laserMode;
    const stroke = laserAnnotation(
      liveId,
      points,
      laser?.page ?? activePointerPageRef.current,
      mode,
      laser?.documentId ?? activeDocumentId,
    );
    syncContextRef.current?.liveStrokes.set(liveId, stroke);
    heldLaserRef.current = [...heldLaserRef.current, stroke];
    // The dot goes as soon as the pen lifts; drawn trails linger briefly.
    scheduleLaserFade(mode === "dot" ? 0 : LASER_HOLD_MS);
  };

  const eraseAt = (point: Point, erasePage = activePointerPageRef.current) => {
    if (!canEdit) return;
    const hit = [...annotations].reverse().find(
      (annotation) =>
        annotation.documentId === activeDocumentId &&
        annotation.page === erasePage &&
        getAnnotationSegments(annotation).some((segment) =>
          segment.some((candidate) => pointDistance(candidate, point) < eraserSize),
        ),
    );

    if (!hit) return;
    const nextAnnotations = annotations.flatMap((annotation) => {
      if (annotation.id !== hit.id) return [annotation];
      if (eraserMode === "stroke") return [];

      const remainingSegments = getAnnotationSegments(annotation).flatMap((segment) => {
        const segments: Point[][] = [];
        let remaining: Point[] = [];
        segment.forEach((candidate) => {
          if (pointDistance(candidate, point) < eraserSize) {
            if (remaining.length >= 2) segments.push(remaining);
            remaining = [];
          } else {
            remaining.push(candidate);
          }
        });
        if (remaining.length >= 2) segments.push(remaining);
        return segments;
      });

      if (remainingSegments.length === 0) return [];
      return [{
        ...annotation,
        points: remainingSegments[0],
        segments: remainingSegments,
      }];
    });
    if (!eraserGestureHasHistoryRef.current) {
      pushHistory();
      eraserGestureHasHistoryRef.current = true;
    }
    setAnnotations(nextAnnotations);
    replaceSharedContent({ annotations, images, textBoxes }, nextAnnotations, images);
  };

  const setTextBoxesNow = (nextTextBoxes: TextBox[]) => {
    textBoxesRef.current = nextTextBoxes;
    setTextBoxes(nextTextBoxes);
  };

  const writeTextBox = (textBox: TextBox) => {
    setTextBoxesNow(
      textBoxesRef.current.some((candidate) => candidate.id === textBox.id)
        ? textBoxesRef.current.map((candidate) =>
            candidate.id === textBox.id ? textBox : candidate,
          )
        : [...textBoxesRef.current, textBox],
    );
    syncContextRef.current?.textBoxes.set(textBox.id, textBox);
  };

  const beginTextEditing = (textBox: TextBox, created = false) => {
    if (!canEdit) return;
    if (!created) pushHistory();
    textEditSessionRef.current = {
      id: textBox.id,
      originalText: textBox.text,
      created,
    };
    setInkColor(textBox.color);
    setTextFontSize(textBox.fontSize);
    setLineSpacing(textBox.lineSpacing ?? LINE_SPACING);
    setSelectedIds([textBox.id]);
    setEditingTextId(textBox.id);
  };

  const updateTextBox = (textBoxId: string, value: string) => {
    const textBox = textBoxesRef.current.find((candidate) => candidate.id === textBoxId);
    if (!textBox) return;
    writeTextBox({ ...textBox, text: value, styles: remapRuns(textBox.text, value, textBox.styles) });
    // Keeps the "typing…" badge alive on the other screen.
    sendPresence({ editingTextId: textBoxId });
  };

  const finishTextEditing = (textBoxId: string) => {
    const session = textEditSessionRef.current;
    textEditSessionRef.current = null;
    setEditingTextId((current) => (current === textBoxId ? null : current));
    const textBox = textBoxesRef.current.find((candidate) => candidate.id === textBoxId);
    if (!textBox) return;

    if (!textBox.text.trim()) {
      const nextTextBoxes = textBoxesRef.current.filter(
        (candidate) => candidate.id !== textBoxId,
      );
      setTextBoxesNow(nextTextBoxes);
      syncContextRef.current?.textBoxes.delete(textBoxId);
      setSelectedIds((ids) => ids.filter((id) => id !== textBoxId));
      // An empty box that was never filled in should leave no undo step.
      if (session && !session.created && session.originalText.trim()) {
        pushHistory();
      }
      return;
    }

    if (session && session.id === textBoxId && session.originalText !== textBox.text) {
      pushHistory();
    }
  };

  const updateSelectedTextBoxes = (updates: Partial<Pick<TextBox, "color" | "fontSize" | "bold" | "lineSpacing">>) => {
    const targetIds = new Set(
      textBoxesRef.current
        .filter(
          (textBox) => selectedIds.includes(textBox.id) || textBox.id === editingTextId,
        )
        .map((textBox) => textBox.id),
    );
    if (targetIds.size === 0) return;
    if (!editingTextId) pushHistory();
    const nextTextBoxes = textBoxesRef.current.map((textBox) =>
      targetIds.has(textBox.id)
        ? {
            ...textBox,
            ...updates,
            // A whole-box change replaces what parts of the box had.
            ...(updates.color !== undefined ? { styles: dropStyle(textBox.text, textBox.styles, "color") } : {}),
            ...(updates.bold !== undefined ? { styles: dropStyle(textBox.text, textBox.styles, "bold") } : {}),
          }
        : textBox,
    );
    setTextBoxesNow(nextTextBoxes);
    const context = syncContextRef.current;
    context?.doc.transact(() => {
      nextTextBoxes
        .filter((textBox) => targetIds.has(textBox.id))
        .forEach((textBox) => context.textBoxes.set(textBox.id, textBox));
    });
  };

  const changeTextSize = (direction: 1 | -1) => {
    const next =
      direction > 0
        ? TEXT_SIZE_STEPS.find((size) => size > textFontSize + 0.0005) ?? TEXT_SIZE_MAX
        : [...TEXT_SIZE_STEPS].reverse().find((size) => size < textFontSize - 0.0005) ??
          TEXT_SIZE_MIN;
    setTextFontSize(next);
    updateSelectedTextBoxes({ fontSize: next });
  };

  const changeLineSpacing = (value: number) => {
    if (!Number.isFinite(value)) return;
    const next = Number(Math.min(LINE_SPACING_MAX, Math.max(LINE_SPACING_MIN, value)).toFixed(2));
    setLineSpacing(next);
    updateSelectedTextBoxes({ lineSpacing: next });
  };

  /** Replace a text box's text while editing, then put the caret back. */
  const replaceEditingText = (textBoxId: string, value: string, caret: number, caretEnd = caret) => {
    updateTextBox(textBoxId, value);
    window.requestAnimationFrame(() => {
      const editor = textEditorRef.current;
      if (!editor) return;
      editor.focus();
      editor.setSelectionRange(caret, caretEnd);
    });
  };

  /** Bullets on or off: the lines under the caret while typing, or every line of the selected text. */
  const toggleBullets = () => {
    const editor = textEditorRef.current;
    if (editingTextId && editor) {
      const value = editor.value;
      const start = value.lastIndexOf("\n", editor.selectionStart - 1) + 1;
      const endBreak = value.indexOf("\n", editor.selectionEnd);
      const end = endBreak === -1 ? value.length : endBreak;
      const lines = value.slice(start, end).split("\n");
      const removing = lines.every((line) => line.startsWith(BULLET));
      const changed = lines.map((line) => (removing ? line.slice(BULLET.length) : line.startsWith(BULLET) ? line : BULLET + line));
      const block = changed.join("\n");
      replaceEditingText(editingTextId, value.slice(0, start) + block + value.slice(end), start + block.length);
      return;
    }
    const targets = textBoxesRef.current.filter((textBox) => selectedIds.includes(textBox.id));
    if (targets.length === 0) return;
    const removing = targets.every((textBox) => textBox.text.split("\n").every((line) => !line || line.startsWith(BULLET)));
    pushHistory();
    const context = syncContextRef.current;
    const updated = new Map(
      targets.map((textBox) => [
        textBox.id,
        withText(
          textBox,
          textBox.text
            .split("\n")
            .map((line) => (!line ? line : removing ? line.replace(BULLET, "") : line.startsWith(BULLET) ? line : BULLET + line))
            .join("\n"),
        ),
      ]),
    );
    const nextTextBoxes = textBoxesRef.current.map((textBox) => updated.get(textBox.id) ?? textBox);
    setTextBoxesNow(nextTextBoxes);
    context?.doc.transact(() => updated.forEach((textBox) => context.textBoxes.set(textBox.id, textBox)));
  };

  /** The text being typed into, and the selected part of it. */
  const editorSelection = () => {
    const editor = textEditorRef.current;
    const textBox = editingTextId ? textBoxesRef.current.find((candidate) => candidate.id === editingTextId) : undefined;
    if (!editor || !textBox) return null;
    return { editor, textBox, start: editor.selectionStart, end: editor.selectionEnd };
  };

  /** Colour: the selected words while typing, otherwise the whole box. */
  const applyTextColor = (color: string) => {
    const selection = editorSelection();
    if (selection && selection.end > selection.start) {
      const { textBox, start, end } = selection;
      writeTextBox({
        ...textBox,
        styles: styleRange(textBox.text, textBox.styles, start, end, { color: color === textBox.color ? null : color }),
      });
      return;
    }
    setInkColor(color);
    updateSelectedTextBoxes({ color });
  };

  /** Bold: the selected words while typing, otherwise the whole box. */
  const toggleTextBold = () => {
    const selection = editorSelection();
    if (selection && selection.end > selection.start) {
      const { textBox, start, end } = selection;
      // A bold box becomes bold parts, so some of it can be made plain.
      const base = textBox.bold ? styleRange(textBox.text, textBox.styles, 0, textBox.text.length, { bold: true }) : textBox.styles;
      const bold = !allBold(textBox.text, base, start, end);
      writeTextBox({ ...textBox, bold: undefined, styles: styleRange(textBox.text, base, start, end, { bold }) });
      return;
    }
    const targets = textBoxesRef.current.filter(
      (textBox) => selectedIds.includes(textBox.id) || textBox.id === editingTextId,
    );
    if (targets.length === 0) return;
    const bold = !targets.every((textBox) => textBox.bold || allBold(textBox.text, textBox.styles, 0, textBox.text.length));
    updateSelectedTextBoxes({ bold: bold || undefined });
  };

  /** Typing **words** makes them bold. */
  const applyBoldMarkdown = (textBoxId: string, value: string, caret: number) => {
    const match = /\*\*([^*\n]+)\*\*$/.exec(value.slice(0, caret));
    const textBox = textBoxesRef.current.find((candidate) => candidate.id === textBoxId);
    if (!match || !textBox) return false;
    const open = caret - match[0].length;
    const styles = remapRuns(textBox.text, value, textBox.styles);
    const bolded = styleRange(value, styles, open + 2, caret - 2, { bold: true });
    const removed = removeChars(value, bolded, [open, open + 1, caret - 2, caret - 1]);
    writeTextBox({ ...textBox, text: removed.text, styles: removed.runs });
    sendPresence({ editingTextId: textBoxId });
    window.requestAnimationFrame(() => {
      const editor = textEditorRef.current;
      if (!editor) return;
      editor.focus();
      editor.setSelectionRange(caret - 4, caret - 4);
    });
    return true;
  };

  /** Enter continues a bulleted list; Enter on an empty bullet ends it. */
  const handleTextEditorKey = (event: KeyboardEvent<HTMLTextAreaElement>, textBoxId: string) => {
    if (event.key !== "Enter" || event.shiftKey || event.metaKey || event.ctrlKey || event.altKey) return false;
    const editor = event.currentTarget;
    const value = editor.value;
    const caret = editor.selectionStart;
    if (caret !== editor.selectionEnd) return false;
    const lineStart = value.lastIndexOf("\n", caret - 1) + 1;
    const line = value.slice(lineStart, caret);
    if (!line.startsWith(BULLET)) return false;
    event.preventDefault();
    if (line === BULLET) {
      // An empty bullet: end the list here.
      replaceEditingText(textBoxId, value.slice(0, lineStart) + value.slice(caret), lineStart);
      return true;
    }
    const insert = "\n" + BULLET;
    replaceEditingText(textBoxId, value.slice(0, caret) + insert + value.slice(caret), caret + insert.length);
    return true;
  };

  const deleteTextBox = (textBoxId: string) => {
    const textBox = textBoxesRef.current.find((candidate) => candidate.id === textBoxId);
    if (!textBox) return;
    pushHistory();
    textEditSessionRef.current = null;
    setEditingTextId(null);
    setTextBoxesNow(textBoxesRef.current.filter((candidate) => candidate.id !== textBoxId));
    syncContextRef.current?.textBoxes.delete(textBoxId);
    setSelectedIds((ids) => ids.filter((id) => id !== textBoxId));
  };

  const handleTextPlacement = (event: ReactMouseEvent<SVGSVGElement>) => {
    if (!canEdit || activeTool !== "text") return;
    if (editingAtPointerDownRef.current) {
      // The first click away from a text box only finishes editing it.
      editingAtPointerDownRef.current = false;
      setSelectedIds([]);
      return;
    }
    const point = pointFromClient(event, event.currentTarget);
    const targetPage = Number(event.currentTarget.dataset.page) || pageNumber;
    setPageNumber(targetPage);
    activePointerPageRef.current = targetPage;

    const existingTextBox = [...textBoxesRef.current]
      .reverse()
      .find(
        (textBox) =>
          textBox.documentId === activeDocumentId &&
          textBox.page === targetPage &&
          point.x >= textBox.x &&
          point.x <= textBox.x + textBox.width &&
          point.y >= textBox.y &&
          point.y <= textBox.y + textBox.height,
      );
    if (existingTextBox) {
      beginTextEditing(existingTextBox);
      return;
    }

    const bounds = event.currentTarget.getBoundingClientRect();
    const pageAspect = bounds.width / Math.max(bounds.height, 1);
    // Font size is stored relative to page width; convert one line to a
    // fraction of page height so the caret lands on the click point.
    const lineHeight = textFontSize * 1.25 * pageAspect;
    const width = Math.min(0.7, Math.max(0.16, 0.98 - point.x));
    const textBox: TextBox = {
      id: createTextBoxId(),
      documentId: activeDocumentId,
      page: targetPage,
      text: "",
      x: Math.max(0.005, Math.min(point.x - 0.01, 1 - width - 0.005)),
      y: Math.max(0.005, Math.min(point.y - lineHeight * 0.55, 0.97 - lineHeight)),
      width,
      height: lineHeight + 0.012,
      color: inkColor,
      fontSize: textFontSize,
      ...(lineSpacing !== LINE_SPACING ? { lineSpacing } : {}),
      author: role,
    };
    pushHistory();
    writeTextBox(textBox);
    beginTextEditing(textBox, true);
  };

  const handleAnnotationDoubleClick = (event: ReactMouseEvent<SVGSVGElement>) => {
    if (!canEdit || activeTool !== "select") return;
    const point = pointFromClient(event, event.currentTarget);
    const targetPage = Number(event.currentTarget.dataset.page) || pageNumber;
    const textBox = [...textBoxesRef.current]
      .reverse()
      .find(
        (candidate) =>
          candidate.documentId === activeDocumentId &&
          candidate.page === targetPage &&
          point.x >= candidate.x &&
          point.x <= candidate.x + candidate.width &&
          point.y >= candidate.y &&
          point.y <= candidate.y + candidate.height,
      );
    if (textBox) beginTextEditing(textBox);
  };

  const handleTextBoxPointerDown = (
    event: PointerEvent<HTMLElement>,
    textBox: TextBox,
    mode: "move" | "resize",
  ) => {
    if (!canEdit || event.button !== 0) return;
    if (event.pointerType === "touch" && touchGestureRef.current) return;
    event.stopPropagation();
    event.preventDefault();
    const pageElement = event.currentTarget.closest(".paper-page");
    if (!(pageElement instanceof HTMLElement)) return;
    const bounds = pageElement.getBoundingClientRect();
    event.currentTarget.setPointerCapture(event.pointerId);
    setSelectedIds([textBox.id]);
    textDragRef.current = {
      id: textBox.id,
      pointerId: event.pointerId,
      mode,
      startX: event.clientX,
      startY: event.clientY,
      pageWidth: bounds.width,
      pageHeight: bounds.height,
      initial: textBox,
      moved: false,
    };
  };

  const handleTextBoxPointerMove = (event: PointerEvent<HTMLElement>) => {
    const drag = textDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    // The button was released somewhere the handle never heard about (it
    // re-rendered away mid-click): a plain hover must not keep dragging.
    if (event.buttons === 0) {
      textDragRef.current = null;
      return;
    }
    event.stopPropagation();
    const deltaX = event.clientX - drag.startX;
    const deltaY = event.clientY - drag.startY;
    if (!drag.moved && Math.hypot(deltaX, deltaY) < 4) return;
    drag.moved = true;
    const { initial } = drag;
    if (drag.mode === "resize") {
      const width = Math.min(
        1 - initial.x,
        Math.max(0.06, initial.width + deltaX / drag.pageWidth),
      );
      writeTextBox({ ...initial, width });
      return;
    }
    writeTextBox({
      ...initial,
      x: Math.min(1 - initial.width, Math.max(0, initial.x + deltaX / drag.pageWidth)),
      y: Math.min(1 - Math.min(initial.height, 0.05), Math.max(0, initial.y + deltaY / drag.pageHeight)),
    });
  };

  const handleTextBoxPointerUp = (event: PointerEvent<HTMLElement>) => {
    const drag = textDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    event.stopPropagation();
    textDragRef.current = null;
    if (drag.moved) {
      if (editingTextId !== drag.id) pushHistory();
      if (editingTextId === drag.id) {
        window.requestAnimationFrame(() => textEditorRef.current?.focus());
      }
      return;
    }
    if (drag.mode === "move" && editingTextId !== drag.id) {
      const textBox = textBoxesRef.current.find((candidate) => candidate.id === drag.id);
      if (textBox) beginTextEditing(textBox);
    }
  };

  const handlePointerDown = (event: PointerEvent<SVGSVGElement>) => {
    if (!canEdit) return;
    if (event.pointerType === "touch" && touchGestureRef.current) return;
    if (event.pointerType === "pen" && !penDetected) {
      setPenDetected(true);
      setNotice("Stylus detected: the pen writes, and fingers now scroll the page.");
    }
    // Palm rejection: once a stylus has been used, fingers never draw.
    if (penDetected && event.pointerType === "touch") return;
    if (event.pointerType === "pen") {
      penDownRef.current = true;
      // A pen landing mid "pinch" (really a palm) wins over the gesture.
      touchGestureRef.current = false;
      releasePage();
    }
    const point = pointFromEvent(event);
    const targetPage = Number(event.currentTarget.dataset.page) || pageNumber;
    activePointerPageRef.current = targetPage;
    setPageNumber(targetPage);

    if (activeTool === "text") {
      editingAtPointerDownRef.current = editingTextId !== null;
      return;
    }

    event.currentTarget.setPointerCapture(event.pointerId);

    if (activeTool === "select") {
      const selectedId = selectedObjectAt(point, targetPage);
      const currentBounds = selectedIds.length > 0 ? getSelectionBounds(targetPage) : null;
      const pointInsideSelection = Boolean(
        currentBounds &&
          point.x >= currentBounds.x &&
          point.x <= currentBounds.x + currentBounds.width &&
          point.y >= currentBounds.y &&
          point.y <= currentBounds.y + currentBounds.height,
      );
      if (!selectedId && !pointInsideSelection) {
        setSelectedIds([]);
        setLassoPoints([point]);
        selectionDragRef.current = {
          mode: "lasso",
          page: targetPage,
          start: point,
          current: point,
          annotations: [],
          images: [],
          textBoxes: [],
          moved: false,
          lassoPoints: [point],
        };
        return;
      }
      const keepCurrentSelection =
        pointInsideSelection || (selectedId !== null && selectedIds.includes(selectedId));
      const nextSelection = keepCurrentSelection
        ? selectedIds
        : event.shiftKey && selectedId && selectedIds.includes(selectedId)
          ? selectedIds.filter((id) => id !== selectedId)
          : event.shiftKey && selectedId
            ? [...selectedIds, selectedId]
            : selectedId
              ? [selectedId]
              : selectedIds;
      setSelectedIds(nextSelection);
      gestureSnapshotRef.current = takeSnapshot();
      selectionDragRef.current = {
        mode: "move",
        page: targetPage,
        start: point,
        current: point,
        annotations: annotations.filter(
          (annotation) =>
            annotation.documentId === activeDocumentId &&
            annotation.page === targetPage &&
            nextSelection.includes(annotation.id),
        ),
        images: images.filter(
          (image) =>
            image.documentId === activeDocumentId &&
            image.page === targetPage &&
            nextSelection.includes(image.id),
        ),
        textBoxes: textBoxes.filter(
          (textBox) =>
            textBox.documentId === activeDocumentId &&
            textBox.page === targetPage &&
            nextSelection.includes(textBox.id),
        ),
        moved: false,
        lassoPoints: [],
      };
      return;
    }

    if (activeTool === "eraser") {
      setEraserCursor({ page: targetPage, point });
      eraserGestureHasHistoryRef.current = false;
      eraseAt(point, targetPage);
      return;
    }

    if (activeTool === "laser") {
      holdLasers();
      {
        const bounds = event.currentTarget.getBoundingClientRect();
        strokeScaleRef.current = {
          pixel: bounds.width > 0 ? 1 / bounds.width : 0,
          aspect: bounds.width > 0 ? bounds.height / bounds.width : 1,
        };
      }
      currentStrokeRef.current = [point];
      const laserStroke: LaserStroke = {
        id: createAnnotationId(),
        documentId: activeDocumentId,
        page: targetPage,
        points: [point],
        mode: laserMode,
        author: role,
      };
      liveStrokeIdRef.current = laserStroke.id;
      activeLaserRef.current = laserStroke;
      setActiveLaser(laserStroke);
      setActiveStrokeId(laserStroke.id);
      updateLiveLaser([point], targetPage);
      return;
    }

    if (activeTool === "shape") {
      const pageElement = pageElementsRef.current.get(targetPage);
      const aspect = pageElement
        ? pageElement.offsetHeight / Math.max(pageElement.offsetWidth, 1)
        : DEFAULT_PAPER.height / DEFAULT_PAPER.width;
      shapeRef.current = { start: point, page: targetPage, segments: [], aspect };
      liveStrokeIdRef.current = createAnnotationId();
      setActiveStrokeId(liveStrokeIdRef.current);
      return;
    }

    currentStrokeRef.current = [point];
    strokeStartedAtRef.current = event.timeStamp;
    {
      const bounds = event.currentTarget.getBoundingClientRect();
      strokeScaleRef.current = {
        pixel: bounds.width > 0 ? 1 / bounds.width : 0,
        aspect: bounds.width > 0 ? bounds.height / bounds.width : 1,
      };
    }
    straightStrokeRef.current = false;
    liveStrokeIdRef.current = createAnnotationId();
    setActiveStrokeId(liveStrokeIdRef.current);
    draftSignal.set({ page: activePointerPageRef.current, segments: [[point]] });
    updateLiveStroke([point], targetPage);
  };

  const handlePointerMove = (event: PointerEvent<SVGSVGElement>) => {
    if (event.pointerType === "touch" && touchGestureRef.current) return;
    const point = pointFromEvent(event);
    if (activeTool === "select") {
      const resize = resizeRef.current;
      if (resize) {
        resize.current = point;
        const scaleX = Math.min(4, Math.max(0.2, (point.x - resize.bounds.x) / Math.max(resize.bounds.width, 0.04)));
        const scaleY = Math.min(4, Math.max(0.2, (point.y - resize.bounds.y) / Math.max(resize.bounds.height, 0.04)));
        const selectedAnnotationIds = new Set(resize.annotations.map((annotation) => annotation.id));
        const selectedImageIds = new Set(resize.images.map((image) => image.id));
        const selectedTextBoxIds = new Set(resize.textBoxes.map((textBox) => textBox.id));
        setAnnotations((current) =>
          current.map((annotation) =>
            selectedAnnotationIds.has(annotation.id)
              ? resizeAnnotation(
                  resize.annotations.find((item) => item.id === annotation.id) ?? annotation,
                  resize.bounds,
                  scaleX,
                  scaleY,
                )
              : annotation,
          ),
        );
        setImages((current) =>
          current.map((image) =>
            selectedImageIds.has(image.id)
              ? resizeImages(
                  resize.images.find((item) => item.id === image.id) ?? image,
                  resize.bounds,
                  scaleX,
                  scaleY,
                )
              : image,
          ),
        );
        setTextBoxes((current) =>
          current.map((textBox) =>
            selectedTextBoxIds.has(textBox.id)
              ? resizeTextBox(
                  resize.textBoxes.find((item) => item.id === textBox.id) ?? textBox,
                  resize.bounds,
                  scaleX,
                  scaleY,
                )
              : textBox,
          ),
        );
        return;
      }
      const drag = selectionDragRef.current;
      if (!drag) return;
      if (drag.mode === "lasso") {
        drag.current = point;
        drag.lassoPoints = [...drag.lassoPoints, point];
        setLassoPoints(drag.lassoPoints);
        return;
      }
      const delta = {
        x: point.x - drag.start.x,
        y: point.y - drag.start.y,
      };
      drag.current = point;
      if (Math.abs(delta.x) > 0.001 || Math.abs(delta.y) > 0.001) {
        drag.moved = true;
      }
      const selectedAnnotationIds = new Set(drag.annotations.map((annotation) => annotation.id));
      const selectedImageIds = new Set(drag.images.map((image) => image.id));
      setAnnotations((current) =>
        current.map((annotation) =>
          selectedAnnotationIds.has(annotation.id)
            ? translateAnnotation(drag.annotations.find((item) => item.id === annotation.id) ?? annotation, delta)
            : annotation,
        ),
      );
      setImages((current) =>
        current.map((image) => {
          const initial = drag.images.find((item) => item.id === image.id);
          if (!selectedImageIds.has(image.id) || !initial) return image;
          return {
            ...image,
            x: clamp(initial.x + delta.x),
            y: clamp(initial.y + delta.y),
          };
        }),
      );
      setTextBoxes((current) =>
        current.map((textBox) => {
          const initial = drag.textBoxes.find((item) => item.id === textBox.id);
          if (!initial) return textBox;
          return translateTextBox(initial, delta);
        }),
      );
      return;
    }
    if (activeTool === "eraser") {
      setEraserCursor({ page: activePointerPageRef.current, point });
      if (event.buttons !== 0) eraseAt(point);
      return;
    }
    if (activeTool === "laser") {
      if (currentStrokeRef.current.length === 0) return;
      const samples =
        typeof event.nativeEvent.getCoalescedEvents === "function"
          ? event.nativeEvent.getCoalescedEvents()
          : [];
      const incoming = (samples.length > 0 ? samples : [event]).map((sample) =>
        pointFromClient(sample, event.currentTarget),
      );
      const rawPoints = [...currentStrokeRef.current];
      incoming.forEach((candidate) => {
        const previous = rawPoints[rawPoints.length - 1];
        if (!previous || pointDistance(previous, candidate) > 0.0006) rawPoints.push(candidate);
      });
      if (rawPoints.length === currentStrokeRef.current.length) return;
      currentStrokeRef.current = rawPoints;
      const nextPoints = smoothStroke(rawPoints, strokeScaleRef.current.pixel, strokeScaleRef.current.aspect, 3.2);
      const nextLaser: LaserStroke = {
        ...(activeLaserRef.current ?? {
          id: liveStrokeIdRef.current,
          documentId: activeDocumentId,
          page: activePointerPageRef.current,
          mode: laserMode,
          author: role,
        }),
        points: nextPoints,
      };
      activeLaserRef.current = nextLaser;
      setActiveLaser(nextLaser);
      updateLiveLaser(nextPoints);
      return;
    }
    if (activeTool === "shape") {
      const shape = shapeRef.current;
      if (!shape) return;
      shape.segments = shapeSegments(shapeKind, shape.start, point, shape.aspect, event.shiftKey);
      draftSignal.set({ page: shape.page, segments: shape.segments });
      const liveId = liveStrokeIdRef.current;
      if (liveId) {
        queueLive({
          id: liveId,
          documentId: activeDocumentId,
          page: shape.page,
          points: shape.segments[0] ?? [],
          segments: shape.segments,
          color: inkColor,
          width: inkWidth,
          opacity: 0.92,
          author: role,
        });
      }
      return;
    }
    if (currentStrokeRef.current.length === 0) return;
    if (event.shiftKey) {
      const straight = sampleLine(currentStrokeRef.current[0], point);
      straightStrokeRef.current = true;
      currentStrokeRef.current = straight;
      draftSignal.set({ page: activePointerPageRef.current, segments: [straight] });
      updateLiveStroke(straight);
      return;
    }
    if (straightStrokeRef.current) {
      // Shift released mid-stroke: carry on freehand from the line's end.
      straightStrokeRef.current = false;
    }
    const svg = event.currentTarget;
    const samples =
      typeof event.nativeEvent.getCoalescedEvents === "function"
        ? event.nativeEvent.getCoalescedEvents()
        : [];
    const incoming = (samples.length > 0 ? samples : [event]).map((sample) =>
      pointFromClient(sample, svg),
    );
    const nextPoints = [...currentStrokeRef.current];
    incoming.forEach((candidate) => {
      const previous = nextPoints[nextPoints.length - 1];
      if (!previous || pointDistance(previous, candidate) > 0.0006) {
        nextPoints.push(candidate);
      }
    });
    if (nextPoints.length === currentStrokeRef.current.length) return;
    currentStrokeRef.current = nextPoints;
    const shown = smoothedStroke(nextPoints);
    draftSignal.set({ page: activePointerPageRef.current, segments: [shown] });
    updateLiveStroke(shown);
  };

  const handlePointerUp = (event?: PointerEvent<SVGSVGElement>) => {
    if (event?.pointerType === "pen") penDownRef.current = false;
    if (event?.pointerType === "touch" && touchGestureRef.current) return;
    if (activeTool === "select") {
      const resize = resizeRef.current;
      if (resize) {
        const scaleX = Math.min(4, Math.max(0.2, (resize.current.x - resize.bounds.x) / Math.max(resize.bounds.width, 0.04)));
        const scaleY = Math.min(4, Math.max(0.2, (resize.current.y - resize.bounds.y) / Math.max(resize.bounds.height, 0.04)));
        const selectedAnnotationIds = new Set(resize.annotations.map((annotation) => annotation.id));
        const selectedImageIds = new Set(resize.images.map((image) => image.id));
        const selectedTextBoxIds = new Set(resize.textBoxes.map((textBox) => textBox.id));
        const nextAnnotations = annotations.map((annotation) =>
          selectedAnnotationIds.has(annotation.id)
            ? resizeAnnotation(
                resize.annotations.find((item) => item.id === annotation.id) ?? annotation,
                resize.bounds,
                scaleX,
                scaleY,
              )
            : annotation,
        );
        const nextImages = images.map((image) =>
          selectedImageIds.has(image.id)
            ? resizeImages(
                resize.images.find((item) => item.id === image.id) ?? image,
                resize.bounds,
                scaleX,
                scaleY,
              )
            : image,
        );
        const nextTextBoxes = textBoxes.map((textBox) =>
          selectedTextBoxIds.has(textBox.id)
            ? resizeTextBox(
                resize.textBoxes.find((item) => item.id === textBox.id) ?? textBox,
                resize.bounds,
                scaleX,
                scaleY,
              )
            : textBox,
        );
        pushHistory();
        const before = gestureSnapshotRef.current ?? { annotations, images, textBoxes };
        gestureSnapshotRef.current = null;
        setAnnotations(nextAnnotations);
        setImages(nextImages);
        setTextBoxesNow(nextTextBoxes);
        replaceSharedContent(before, nextAnnotations, nextImages, nextTextBoxes);
        resizeRef.current = null;
        return;
      }
      const drag = selectionDragRef.current;
      if (drag?.mode === "lasso") {
        const polygon = drag.lassoPoints;
        if (polygon.length >= 3) {
          const nextSelection = [
            ...annotations
              .filter(
                (annotation) =>
                  annotation.documentId === activeDocumentId &&
                  annotation.page === drag.page &&
                  getAnnotationSegments(annotation).some((segment) =>
                    segment.some((point) => pointInPolygon(point, polygon)),
                  ),
              )
              .map((annotation) => annotation.id),
            ...images
              .filter(
                (image) =>
                  image.documentId === activeDocumentId &&
                  image.page === drag.page &&
                  rectIntersectsPolygon(
                    { x: image.x, y: image.y, width: image.width, height: image.height },
                    polygon,
                  ),
              )
              .map((image) => image.id),
            ...textBoxes
              .filter(
                (textBox) =>
                  textBox.documentId === activeDocumentId &&
                  textBox.page === drag.page &&
                  rectIntersectsPolygon(
                    { x: textBox.x, y: textBox.y, width: textBox.width, height: textBox.height },
                    polygon,
                  ),
              )
              .map((textBox) => textBox.id),
          ];
          setSelectedIds(nextSelection);
          if (nextSelection.length === 0) setNotice("No objects were inside that selection.");
        }
        setLassoPoints([]);
        selectionDragRef.current = null;
        return;
      }
      if (drag?.moved) {
        const delta = {
          x: drag.current.x - drag.start.x,
          y: drag.current.y - drag.start.y,
        };
        const selectedAnnotationIds = new Set(
          drag.annotations.map((annotation) => annotation.id),
        );
        const selectedImageIds = new Set(drag.images.map((image) => image.id));
        const selectedTextBoxIds = new Set(drag.textBoxes.map((textBox) => textBox.id));
        const nextAnnotations = annotations.map((annotation) =>
          selectedAnnotationIds.has(annotation.id)
            ? translateAnnotation(
                drag.annotations.find((item) => item.id === annotation.id) ?? annotation,
                delta,
              )
            : annotation,
        );
        const nextImages = images.map((image) => {
          const initial = drag.images.find((item) => item.id === image.id);
          if (!selectedImageIds.has(image.id) || !initial) return image;
          return {
            ...image,
            x: clamp(initial.x + delta.x),
            y: clamp(initial.y + delta.y),
          };
        });
        const nextTextBoxes = textBoxes.map((textBox) =>
          selectedTextBoxIds.has(textBox.id)
            ? translateTextBox(
                drag.textBoxes.find((item) => item.id === textBox.id) ?? textBox,
                delta,
              )
            : textBox,
        );
        pushHistory();
        const before = gestureSnapshotRef.current ?? { annotations, images, textBoxes };
        setAnnotations(nextAnnotations);
        setImages(nextImages);
        setTextBoxesNow(nextTextBoxes);
        replaceSharedContent(before, nextAnnotations, nextImages, nextTextBoxes);
      }
      gestureSnapshotRef.current = null;
      selectionDragRef.current = null;
      return;
    }
    if (activeTool === "eraser") {
      eraserGestureHasHistoryRef.current = false;
      return;
    }
    if (activeTool === "laser") {
      finishLaser();
      return;
    }
    if (activeTool === "shape") {
      finishShape();
      return;
    }
    finishStroke(event?.timeStamp);
  };

  const handlePointerLeave = () => {
    if (activeTool === "eraser") setEraserCursor(null);
  };

  const finishShape = () => {
    const shape = shapeRef.current;
    shapeRef.current = null;
    draftSignal.set(null);
    if (liveStrokeIdRef.current) {
      syncContextRef.current?.liveStrokes.delete(liveStrokeIdRef.current);
      liveStrokeIdRef.current = "";
    }
    setActiveStrokeId("");
    if (!shape || shape.segments.length === 0) return;
    const all = shape.segments.flat();
    const width = Math.max(...all.map((point) => point.x)) - Math.min(...all.map((point) => point.x));
    const height = Math.max(...all.map((point) => point.y)) - Math.min(...all.map((point) => point.y));
    if (Math.max(width, height) < 0.008) return;
    const annotation: Annotation = {
      id: createAnnotationId(),
      documentId: activeDocumentId,
      page: shape.page,
      points: shape.segments[0],
      segments: shape.segments,
      color: inkColor,
      width: inkWidth,
      opacity: 0.92,
      author: role,
    };
    pushHistory();
    const nextAnnotations = [...annotationsRef.current, annotation];
    annotationsRef.current = nextAnnotations;
    setAnnotations(nextAnnotations);
    syncContextRef.current?.annotations.set(annotation.id, annotation);
  };

  const tryScribbleErase = (points: Point[], endedAt: number) => {
    // Judge it in screen pixels: how big and how fast the hand moved, however
    // far the page is zoomed.
    const { pixel, aspect } = strokeScaleRef.current;
    if (pixel <= 0) return false;
    const toScreen = (point: Point) => ({ x: point.x / pixel, y: (point.y * aspect) / pixel });
    const swings = scribbleSwings(points.map(toScreen), endedAt - strokeStartedAtRef.current);
    if (!swings) return false;

    const pad = 0.006;
    const minX = Math.min(...points.map((point) => point.x)) - pad;
    const maxX = Math.max(...points.map((point) => point.x)) + pad;
    const minY = Math.min(...points.map((point) => point.y)) - pad;
    const maxY = Math.max(...points.map((point) => point.y)) + pad;
    const page = activePointerPageRef.current;

    const doomedAnnotations = strokesUnderScribble(
      swings,
      annotationsRef.current
        .filter((annotation) => annotation.documentId === activeDocumentId && annotation.page === page)
        .map((annotation) => ({
          id: annotation.id,
          lines: getAnnotationSegments(annotation).map((line) => line.map(toScreen)),
        })),
    );
    const doomedText = new Set(
      textBoxesRef.current
        .filter((textBox) => {
          if (textBox.documentId !== activeDocumentId || textBox.page !== page) return false;
          const overlapX = Math.max(0, Math.min(maxX, textBox.x + textBox.width) - Math.max(minX, textBox.x));
          const overlapY = Math.max(0, Math.min(maxY, textBox.y + textBox.height) - Math.max(minY, textBox.y));
          return overlapX * overlapY >= textBox.width * textBox.height * 0.45;
        })
        .map((textBox) => textBox.id),
    );
    if (doomedAnnotations.size === 0 && doomedText.size === 0) return false;

    pushHistory();
    const nextAnnotations = annotationsRef.current.filter(
      (annotation) => !doomedAnnotations.has(annotation.id),
    );
    const nextTextBoxes = textBoxesRef.current.filter(
      (textBox) => !doomedText.has(textBox.id),
    );
    annotationsRef.current = nextAnnotations;
    setAnnotations(nextAnnotations);
    setTextBoxesNow(nextTextBoxes);
    const context = syncContextRef.current;
    context?.doc.transact(() => {
      doomedAnnotations.forEach((id) => context.annotations.delete(id));
      doomedText.forEach((id) => context.textBoxes.delete(id));
    });
    const removed = doomedAnnotations.size + doomedText.size;
    setNotice(`Scribble erased ${removed} item${removed === 1 ? "" : "s"}. Press ⌘Z to bring ${removed === 1 ? "it" : "them"} back.`);
    return true;
  };

  const smoothedStroke = (points: Point[]) =>
    smoothingEnabled && (activeTool === "pen" || activeTool === "highlighter") && !straightStrokeRef.current
      ? smoothStroke(points, strokeScaleRef.current.pixel, strokeScaleRef.current.aspect)
      : points;

  const finishStroke = (endedAt = strokeStartedAtRef.current) => {
    if (
      currentStrokeRef.current.length >= 10 &&
      activeTool === "pen" &&
      scribbleEraseEnabled &&
      !straightStrokeRef.current &&
      tryScribbleErase(currentStrokeRef.current, endedAt)
    ) {
      if (liveStrokeIdRef.current) {
        syncContextRef.current?.liveStrokes.delete(liveStrokeIdRef.current);
        liveStrokeIdRef.current = "";
      }
      setActiveStrokeId("");
      currentStrokeRef.current = [];
      draftSignal.set(null);
      return;
    }
    straightStrokeRef.current = false;
    // A quick tap or tick can register a single point; keep it as a dot.
    if (currentStrokeRef.current.length === 1 && (activeTool === "pen" || activeTool === "highlighter")) {
      const [dot] = currentStrokeRef.current;
      currentStrokeRef.current = [dot, { ...dot, x: dot.x + 0.0005 }];
    }
    if (currentStrokeRef.current.length < 2) {
      currentStrokeRef.current = [];
      draftSignal.set(null);
      if (liveStrokeIdRef.current) {
        syncContextRef.current?.liveStrokes.delete(liveStrokeIdRef.current);
        liveStrokeIdRef.current = "";
      }
      setActiveStrokeId("");
      return;
    }

    const finalPoints = compactPoints(smoothedStroke(currentStrokeRef.current));
    const annotation: Annotation = {
      id: createAnnotationId(),
      documentId: activeDocumentId,
      page: activePointerPageRef.current,
      points: finalPoints,
      color: inkColor,
      width: activeTool === "highlighter" ? highlighterWidth : inkWidth,
      opacity: activeTool === "highlighter" ? 0.28 : 0.92,
      author: role,
    };

    pushHistory();
    // Functional update: a second stroke can finish before the first re-renders.
    setAnnotations((current) => [...current, annotation]);
    syncContextRef.current?.annotations.set(annotation.id, annotation);
    if (liveStrokeIdRef.current) {
      syncContextRef.current?.liveStrokes.delete(liveStrokeIdRef.current);
      liveStrokeIdRef.current = "";
    }
    setActiveStrokeId("");
    activeLaserRef.current = null;
    setActiveLaser(null);
    currentStrokeRef.current = [];
    draftSignal.set(null);
  };

  // Undo covers only what this person did here, never the other person's ink.
  const undo = () => {
    if (canEdit) undoManagerRef.current?.undo();
  };

  const redo = () => {
    if (canEdit) undoManagerRef.current?.redo();
  };

  const clearPage = () => {
    if (!canEdit) return;
    const pageAnnotations = annotations.filter(
      (annotation) =>
        annotation.documentId === activeDocumentId &&
        annotation.page === pageNumber,
    );
    const pageImages = images.filter(
      (image) => image.documentId === activeDocumentId && image.page === pageNumber,
    );
    const pageTextBoxes = textBoxes.filter(
      (textBox) => textBox.documentId === activeDocumentId && textBox.page === pageNumber,
    );
    if (pageAnnotations.length === 0 && pageImages.length === 0 && pageTextBoxes.length === 0) return;
    const nextAnnotations = annotations.filter(
      (annotation) =>
        annotation.documentId !== activeDocumentId || annotation.page !== pageNumber,
    );
    const nextImages = images.filter(
      (image) => image.documentId !== activeDocumentId || image.page !== pageNumber,
    );
    const nextTextBoxes = textBoxes.filter(
      (textBox) => textBox.documentId !== activeDocumentId || textBox.page !== pageNumber,
    );
    pushHistory();
    setAnnotations(nextAnnotations);
    setImages(nextImages);
    setTextBoxesNow(nextTextBoxes);
    replaceSharedContent({ annotations, images, textBoxes }, nextAnnotations, nextImages, nextTextBoxes);
    setNotice(`Ink, images, and text cleared from page ${pageNumber}.`);
  };

  const deleteSelection = useCallback(() => {
    if (!canEdit || selectedIds.length === 0) return;
    const nextAnnotations = annotations.filter(
      (annotation) => !selectedIds.includes(annotation.id),
    );
    const nextImages = images.filter((image) => !selectedIds.includes(image.id));
    const nextTextBoxes = textBoxes.filter((textBox) => !selectedIds.includes(textBox.id));
    pushHistory();
    setAnnotations(nextAnnotations);
    setImages(nextImages);
    setTextBoxesNow(nextTextBoxes);
    setSelectedIds([]);
    replaceSharedContent({ annotations, images, textBoxes }, nextAnnotations, nextImages, nextTextBoxes);
    setNotice("Selected content deleted.");
  }, [annotations, canEdit, images, pushHistory, replaceSharedContent, selectedIds, textBoxes]);

  useEffect(() => {
    const handleSelectionDelete = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Backspace" && event.key !== "Delete") return;
      const target = event.target;
      if (
        target instanceof HTMLElement &&
        target.closest("input, textarea, select, [contenteditable='true']")
      ) {
        return;
      }
      if (!canEdit || selectedIds.length === 0) return;
      event.preventDefault();
      deleteSelection();
    };

    window.addEventListener("keydown", handleSelectionDelete);
    return () => window.removeEventListener("keydown", handleSelectionDelete);
  }, [canEdit, deleteSelection, selectedIds.length]);

  useEffect(() => {
    shortcutActionsRef.current = {
      undo,
      redo,
      clearSelection: () => {
        setSelectedIds([]);
        setLassoPoints([]);
      },
    };
  });

  useEffect(() => {
    const toolKeys: Record<string, Tool> = {
      v: "select",
      t: "text",
      p: "pen",
      h: "highlighter",
      e: "eraser",
      l: "laser",
      s: "shape",
    };
    const handleShortcut = (event: globalThis.KeyboardEvent) => {
      const target = event.target;
      if (
        target instanceof HTMLElement &&
        target.closest("input, textarea, select, [contenteditable='true']")
      ) {
        return;
      }
      const actions = shortcutActionsRef.current;
      const key = event.key.toLowerCase();
      if ((event.metaKey || event.ctrlKey) && !event.altKey) {
        if (key === "z") {
          event.preventDefault();
          if (event.shiftKey) actions?.redo();
          else actions?.undo();
        } else if (key === "y") {
          event.preventDefault();
          actions?.redo();
        }
        return;
      }
      if (event.altKey || event.metaKey || event.ctrlKey) return;
      if (key === "escape") {
        actions?.clearSelection();
        return;
      }
      const tool = toolKeys[key];
      if (!tool || !canEdit) return;
      if (tool === "laser" && roleRef.current === "student") return;
      event.preventDefault();
      setActiveTool(tool);
    };
    window.addEventListener("keydown", handleShortcut);
    return () => window.removeEventListener("keydown", handleShortcut);
  }, [canEdit]);

  const updateFollowDevice = (next: "main" | "second") => {
    const session = syncContextRef.current?.session;
    if (role !== "tutor" || !session) return;
    setFollowDevice(next);
    session.set("followDevice", next);
    if (leadsStudentView()) scheduleTutorViewportSync();
    const mine = (secondDevice ? "second" : "main") === next;
    setNotice(mine ? "The student now follows this device." : "The student now follows your other device.");
  };

  const updateMirrorTutors = (next: boolean) => {
    const session = syncContextRef.current?.session;
    if (role !== "tutor" || !session) return;
    setMirrorTutors(next);
    session.doc?.transact(() => {
      session.set("mirrorTutors", next);
      // Whatever this device shows becomes what both show.
      if (next) session.set("leader", deviceIdRef.current);
    });
    scheduleTutorViewportSync();
    setNotice(
      next
        ? "Both of your devices now show the same view. The one you use leads."
        : "Your devices move independently again.",
    );
  };

  const updateStudentViewMode = (nextMode: StudentViewMode) => {
    if (role !== "tutor") return;
    studentViewModeRef.current = nextMode;
    setStudentViewMode(nextMode);
    syncContextRef.current?.session.set("viewMode", nextMode);
    if (nextMode === "follow") scheduleTutorViewportSync();
    setNotice(
      nextMode === "follow"
        ? "Student view is now following your page."
        : "Student can now navigate pages independently.",
    );
  };

  const updateStudentCanEdit = (nextCanEdit: boolean) => {
    if (role !== "tutor") return;
    studentCanEditRef.current = nextCanEdit;
    setStudentCanEdit(nextCanEdit);
    syncContextRef.current?.session.set("studentCanEdit", nextCanEdit);
    setNotice(
      nextCanEdit
        ? "Student can annotate the shared document."
        : "Student is now in read-only mode.",
    );
  };

  const switchRole = (nextRole: Role) => {
    if (nextRole === role) return;
    if (nextRole === "tutor" && !rolePreviewActive) return;

    let nextCode = sessionCode;
    if (nextRole === "tutor" && nextCode === "------") {
      nextCode = window.localStorage.getItem(SESSION_STORAGE_KEY) || createSessionCode();
      window.localStorage.setItem(SESSION_STORAGE_KEY, nextCode);
    }

    setRolePreviewActive(nextRole === "student" ? true : false);
    setRole(nextRole);
    setSessionCode(nextCode);
    setJoinPromptVisible(false);
    window.history.replaceState(null, "", `/tutoring?room=${nextCode}&role=${nextRole}`);
    setNotice(nextRole === "student" ? "Student view is ready." : "Tutor controls are ready.");
  };

  const updatePaper = (update: Partial<PaperMeta>) => {
    if (role !== "tutor") return;
    const next = { ...activePaper, ...update };
    paperMetaRef.current = { ...paperMetaRef.current, [activeDocumentId]: next };
    setPaperMeta(paperMetaRef.current);
    syncContextRef.current?.paper.set(activeDocumentId, next);
  };

  const addBlankPage = () => {
    const pages = Math.min(50, activePaper.pages + 1);
    updatePaper({ pages });
    pageCountRef.current = pages;
    window.requestAnimationFrame(() => updatePage(pages));
  };

  /** Delete the page in view. Its ink stays with it, so restoring brings everything back. */
  const deletePage = () => {
    setDeletePageOpen(false);
    if (role !== "tutor" || shownPageCount <= 1 || removedPages.includes(pageNumber)) return;
    const label = pageLabel(pageNumber);
    setSelectedIds([]);
    updatePaper({ removed: [...removedPages, pageNumber].sort((left, right) => left - right) });
    updatePage(pageNumber);
    setNotice(`Page ${label} deleted. Press the bin again to bring it back.`);
  };

  const restorePages = () => {
    setDeletePageOpen(false);
    if (role !== "tutor" || removedPages.length === 0) return;
    const [first] = removedPages;
    const count = removedPages.length;
    updatePaper({ removed: undefined });
    window.requestAnimationFrame(() => updatePage(first));
    setNotice(count === 1 ? "The deleted page is back." : `${count} deleted pages are back.`);
  };

  const bringStudentHere = () => {
    if (role !== "tutor") return;
    syncContextRef.current?.session.set("summon", { page: pageNumber, nonce: Date.now() });
    setNotice(`Brought the student to page ${pageLabel(pageNumber)}.`);
  };

  const inviteLinkFor = (target: "student" | "device") =>
    typeof window === "undefined"
      ? ""
      : `${window.location.origin}/tutoring?room=${sessionCode}&role=${target === "device" ? "tutor&device=second" : "student"}${debugEnabled ? "&debug=1" : ""}`;
  const inviteUrl = inviteLinkFor(inviteTarget);

  const copyInvite = async (target: "student" | "device" = "student") => {
    try {
      await navigator.clipboard.writeText(inviteLinkFor(target));
      setNotice(target === "device" ? "Link for your other device copied." : "Invite link copied to clipboard.");
    } catch {
      setNotice(
        target === "device"
          ? "Open the link shown on your other device."
          : `Share code ${sessionCode} with your student.`,
      );
    }
  };

  const openInvite = (target: "student" | "device") => {
    setInviteTarget(target);
    setInviteOpen(true);
  };

  const regenerateSessionCode = () => {
    if (role !== "tutor") return;
    const nextCode = createSessionCode();
    window.localStorage.setItem(SESSION_STORAGE_KEY, nextCode);
    pendingPdfRef.current = pdfFileRef.current;
    pendingPdfIdRef.current = pdfFileRef.current ? activeDocumentId : null;
    pendingBlankDocumentRef.current =
      documentKind === "blank" ? activeDocumentId : null;
    setSessionCode(nextCode);
    window.history.replaceState(
      null,
      "",
      `/tutoring?room=${nextCode}&role=tutor`,
    );
    setConnectionStatus("starting");
    setNotice(`New session ${nextCode} created. Share the new invite link.`);
  };

  const joinSession = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const nextCode = joinCode.trim().toUpperCase();
    if (nextCode.length < 4) return;
    setRole("student");
    setJoinPromptVisible(false);
    setSessionCode(nextCode);
    window.history.replaceState(
      null,
      "",
      `/tutoring?room=${nextCode}&role=student`,
    );
    setNotice(`Joining session ${nextCode}…`);
  };

  const exportAnnotatedPdf = async (
    targetDocumentId = activeDocumentId,
    requestedName = "",
    range: { from: number; to: number } = { from: 1, to: Infinity },
  ): Promise<boolean> => {
    if (pdfLoading) return false;

    const targetDocument = openDocumentsRef.current.find(
      (document) => document.id === targetDocumentId,
    );
    const targetKind = targetDocument?.kind ?? documentKind;
    const targetPdfFile = targetDocument?.file ?? (targetDocumentId === activeDocumentId ? pdfFile : null);
    const targetName = targetDocument?.name ?? documentName;
    // Deleted pages are left out, and the range counts the pages that are left.
    const targetRemoved = paperMeta[targetDocumentId]?.removed ?? [];
    const isExported = (page: number) => {
      if (targetRemoved.includes(page)) return false;
      const label = page - targetRemoved.filter((removed) => removed < page).length;
      return label >= range.from && label <= range.to;
    };

    const drawAnnotations = (
      context: CanvasRenderingContext2D,
      pageAnnotations: Annotation[],
      width: number,
      height: number,
    ) => {
      pageAnnotations.forEach((annotation) => {
        context.save();
        context.beginPath();
        getAnnotationSegments(annotation).forEach((segment) => {
          if (segment.length === 0) return;
          context.moveTo(segment[0].x * width, segment[0].y * height);
          segment.slice(1).forEach((point) => {
            context.lineTo(point.x * width, point.y * height);
          });
        });
        context.strokeStyle = annotation.color;
        context.lineWidth = annotation.width * height;
        context.globalAlpha = annotation.opacity;
        context.lineCap = "round";
        context.lineJoin = "round";
        context.stroke();
        context.restore();
      });
    };

    const drawTextBoxes = (
      context: CanvasRenderingContext2D,
      pageTextBoxes: TextBox[],
      width: number,
      height: number,
    ) => {
      pageTextBoxes.forEach((textBox) => {
        const fontSize = Math.max(8, textBox.fontSize * width);
        const lineHeight = fontSize * (textBox.lineSpacing ?? LINE_SPACING);
        // Mirror the on-screen box: padding is 0.5% / 0.8% of page width.
        const paddingX = 0.008 * width;
        const paddingY = 0.005 * width;
        const maxWidth = textBox.width * width - paddingX * 2;
        const maxHeight = textBox.height * height + lineHeight;
        const font = (bold: boolean) => `${bold ? "bold " : ""}${fontSize}px Arial, sans-serif`;
        // Words made of styled pieces, wrapped into lines like the screen does.
        type Piece = { text: string; bold: boolean; color: string };
        const lines: Piece[][] = [];
        context.save();
        const measure = (pieces: Piece[]) =>
          pieces.reduce((total, piece) => {
            context.font = font(piece.bold);
            return total + context.measureText(piece.text).width;
          }, 0);
        let offset = 0;
        textBox.text.split("\n").forEach((paragraph) => {
          const styled = richSegments(textBox.text, textBox.styles, textBox.bold);
          // Styles for this paragraph's characters.
          const chars: { ch: string; bold: boolean; color: string }[] = [];
          let position = 0;
          styled.forEach((segment) => {
            for (const ch of segment.text) {
              if (position >= offset && position < offset + paragraph.length) {
                chars.push({ ch, bold: segment.bold, color: segment.color ?? textBox.color });
              }
              position += ch.length;
            }
          });
          offset += paragraph.length + 1;
          const words: Piece[][] = [];
          let word: Piece[] = [];
          chars.forEach(({ ch, bold, color }) => {
            if (/\s/.test(ch)) {
              if (word.length) words.push(word);
              word = [];
              return;
            }
            const last = word[word.length - 1];
            if (last && last.bold === bold && last.color === color) last.text += ch;
            else word.push({ text: ch, bold, color });
          });
          if (word.length) words.push(word);
          if (words.length === 0) {
            lines.push([]);
            return;
          }
          let line: Piece[] = [];
          words.forEach((nextWord) => {
            const candidate = line.length ? [...line, { text: " ", bold: false, color: textBox.color }, ...nextWord] : nextWord;
            if (line.length && measure(candidate) > maxWidth) {
              lines.push(line);
              line = nextWord;
            } else {
              line = candidate;
            }
          });
          if (line.length) lines.push(line);
        });
        context.textBaseline = "middle";
        lines.forEach((line, index) => {
          const top = textBox.y * height + paddingY + index * lineHeight;
          if (top > textBox.y * height + maxHeight) return;
          let x = textBox.x * width + paddingX;
          line.forEach((piece) => {
            context.font = font(piece.bold);
            context.fillStyle = piece.color;
            // The first line stays put whatever the spacing, as on screen.
            context.fillText(piece.text, x, top + (fontSize * LINE_SPACING) / 2);
            x += context.measureText(piece.text).width;
          });
        });
        context.restore();
      });
    };

    const loadImage = (source: string) =>
      new Promise<HTMLImageElement>((resolve, reject) => {
        const image = new window.Image();
        image.onload = () => resolve(image);
        image.onerror = () => reject(new Error("Image could not be loaded"));
        image.src = source;
      });

    try {
      const rasterPages: RasterPdfPage[] = [];
      const targetDeck = targetDocument?.deck ?? null;
      if (targetKind === "slides" && targetDeck) {
        const { createSlideRasterizer } = await import("./slideExport");
        const rasterizer = await createSlideRasterizer(targetDeck, 1920);
        try {
          for (let index = 0; index < targetDeck.slides.length; index += 1) {
            const currentPage = index + 1;
            if (!isExported(currentPage)) continue;
            const { canvas, context } = await rasterizer.draw(index);
            const onPage = <T extends { documentId: string; page: number }>(item: T) =>
              item.documentId === targetDocumentId && item.page === currentPage;
            for (const image of images.filter(onPage)) {
              const imageElement = await loadImage(image.src);
              context.drawImage(
                imageElement,
                image.x * canvas.width,
                image.y * canvas.height,
                image.width * canvas.width,
                image.height * canvas.height,
              );
            }
            drawAnnotations(context, annotations.filter(onPage), canvas.width, canvas.height);
            drawTextBoxes(context, textBoxes.filter(onPage), canvas.width, canvas.height);
            rasterPages.push({
              bytes: dataUrlToBytes(canvas.toDataURL("image/jpeg", 0.95)),
              width: targetDeck.width / EMU_PER_PT,
              height: targetDeck.height / EMU_PER_PT,
              pixelWidth: canvas.width,
              pixelHeight: canvas.height,
            });
          }
        } finally {
          rasterizer.dispose();
        }
      } else if (targetKind === "pdf" && targetPdfFile) {
        const pdfjs = (await import("pdfjs-dist/legacy/build/pdf.mjs")) as unknown as typeof import("pdfjs-dist/build/pdf.mjs");
        pdfjs.GlobalWorkerOptions.workerSrc = new URL(
          "pdfjs-dist/legacy/build/pdf.worker.mjs",
          import.meta.url,
        ).toString();
        const data = await targetPdfFile.arrayBuffer();
        const pdfDocument = await pdfjs.getDocument({ data }).promise;

        for (let currentPage = 1; currentPage <= pdfDocument.numPages; currentPage += 1) {
          if (!isExported(currentPage)) continue;
          const page = await pdfDocument.getPage(currentPage);
          const pageSize = page.getViewport({ scale: 1 });
          const viewport = page.getViewport({ scale: 2.2 });
          const canvas = window.document.createElement("canvas");
          canvas.width = Math.ceil(viewport.width);
          canvas.height = Math.ceil(viewport.height);
          const context = canvas.getContext("2d");
          if (!context) continue;
          await page.render({ canvasContext: context, viewport }).promise;

          const pageImages = images.filter(
            (image) =>
              image.documentId === targetDocumentId && image.page === currentPage,
          );
          for (const image of pageImages) {
            const imageElement = await loadImage(image.src);
            context.drawImage(
              imageElement,
              image.x * canvas.width,
              image.y * canvas.height,
              image.width * canvas.width,
              image.height * canvas.height,
            );
          }

          drawAnnotations(
            context,
            annotations.filter(
              (annotation) =>
                annotation.documentId === targetDocumentId &&
                annotation.page === currentPage,
            ),
            canvas.width,
            canvas.height,
          );
          drawTextBoxes(
            context,
            textBoxes.filter(
              (textBox) =>
                textBox.documentId === targetDocumentId &&
                textBox.page === currentPage,
            ),
            canvas.width,
            canvas.height,
          );
          if (targetDocumentId === activeDocumentId && currentPage === activePointerPageRef.current && draftSignal.get()?.segments.length) {
            const draft = draftSignal.get()?.segments ?? [];
            drawAnnotations(
              context,
              [{
                id: "active-export-stroke",
                documentId: targetDocumentId,
                page: currentPage,
                points: draft[0],
                segments: draft,
                color: inkColor,
                width: activeTool === "highlighter" ? highlighterWidth : inkWidth,
                opacity: activeTool === "highlighter" ? 0.28 : 0.92,
                author: role,
              }],
              canvas.width,
              canvas.height,
            );
          }

          rasterPages.push({
            bytes: dataUrlToBytes(canvas.toDataURL("image/jpeg", 0.97)),
            width: pageSize.width,
            height: pageSize.height,
            pixelWidth: canvas.width,
            pixelHeight: canvas.height,
          });
        }
      } else {
        const paper = paperMeta[targetDocumentId] ?? { style: "plain", pages: 1 };
        const pageTotal = targetKind === "blank" ? paper.pages : 1;
        for (let currentPage = 1; currentPage <= pageTotal; currentPage += 1) {
          if (!isExported(currentPage)) continue;
          const canvas = window.document.createElement("canvas");
          canvas.width = 1224;
          canvas.height = 1584;
          const context = canvas.getContext("2d");
          if (!context) throw new Error("Canvas is unavailable");
          context.fillStyle = "#fffefa";
          context.fillRect(0, 0, canvas.width, canvas.height);
          if (targetKind === "blank") drawPaperRuling(context, paper.style, canvas.width, canvas.height);
          const pageImages = images.filter(
            (image) => image.documentId === targetDocumentId && image.page === currentPage,
          );
          for (const image of pageImages) {
            const imageElement = await loadImage(image.src);
            context.drawImage(
              imageElement,
              image.x * canvas.width,
              image.y * canvas.height,
              image.width * canvas.width,
              image.height * canvas.height,
            );
          }
          drawAnnotations(
            context,
            annotations.filter(
              (annotation) =>
                annotation.documentId === targetDocumentId && annotation.page === currentPage,
            ),
            canvas.width,
            canvas.height,
          );
          drawTextBoxes(
            context,
            textBoxes.filter(
              (textBox) =>
                textBox.documentId === targetDocumentId && textBox.page === currentPage,
            ),
            canvas.width,
            canvas.height,
          );
          rasterPages.push({
            bytes: dataUrlToBytes(canvas.toDataURL("image/jpeg", 0.97)),
            width: DEFAULT_PAPER.width,
            height: DEFAULT_PAPER.height,
            pixelWidth: canvas.width,
            pixelHeight: canvas.height,
          });
        }
      }

      if (rasterPages.length === 0) throw new Error("No pages to export");
      const blob = new Blob([buildRasterPdf(rasterPages)], { type: "application/pdf" });
      const url = URL.createObjectURL(blob);
      const link = window.document.createElement("a");
      link.href = url;
      link.download = getExportFileName(requestedName, targetName);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      setNotice("Annotated PDF exported.");
      return true;
    } catch {
      setNotice("The annotated PDF could not be exported.");
      return false;
    }
  };

  const removeDocument = (documentId: string) => {
    if (role !== "tutor") return;
    const closingDocument = openDocumentsRef.current.find(
      (document) => document.id === documentId,
    );
    if (!closingDocument) return;
    closedDocumentIdsRef.current.add(documentId);
    {
      const session = syncContextRef.current?.session;
      const closed = session?.get("closedDocuments");
      session?.set("closedDocuments", [...(Array.isArray(closed) ? closed.slice(-40) : []), documentId]);
    }

    const nextDocuments = openDocumentsRef.current.filter(
      (document) => document.id !== documentId,
    );
    if (nextDocuments.length === 0) {
      nextDocuments.push({
        id: createDocumentId(),
        kind: "blank",
        name: "Untitled notes",
        pageCount: 1,
      });
    }
    const nextAnnotations = annotations.filter(
      (annotation) => annotation.documentId !== documentId,
    );
    const nextImages = images.filter((image) => image.documentId !== documentId);
    const nextTextBoxes = textBoxes.filter((textBox) => textBox.documentId !== documentId);
    openDocumentsRef.current = nextDocuments;
    setOpenDocuments(nextDocuments);
    setAnnotations(nextAnnotations);
    setImages(nextImages);
    setTextBoxesNow(nextTextBoxes);
    clearHistory();
    const isClosingActivePdf =
      (closingDocument.kind === "pdf" || closingDocument.kind === "slides") &&
      activeDocumentIdRef.current === closingDocument.id;
    if (isClosingActivePdf) {
      pdfFileRef.current = null;
      pdfDocumentRef.current = null;
      setPdfFile(null);
      window.localStorage.removeItem(PDF_STORAGE_KEY);
    }
    if (closingDocument.kind === "sample") {
      window.localStorage.setItem(SAMPLE_DISMISSED_KEY, "true");
    }

    if (activeDocumentId === documentId) {
      activateDocument(nextDocuments[0].id);
    }
    replaceSharedContent({ annotations, images, textBoxes }, nextAnnotations, nextImages, nextTextBoxes);
    clearHistory();
    setCloseDocumentId(null);
    setNotice(`${closingDocument.name} and its annotations were closed permanently.`);
  };

  const requestCloseDocument = (documentId: string) => {
    if (role !== "tutor") return;
    const document = openDocumentsRef.current.find((item) => item.id === documentId);
    if (document) setCloseDocumentId(documentId);
  };

  /** Pages left in an open document, or null while its file has not been read yet. */
  const pagesToExport = (document: OpenDocument | null) => {
    if (!document) return null;
    const paper = paperMeta[document.id];
    const removed = paper?.removed?.length ?? 0;
    if (document.kind === "blank") return Math.max(1, (paper?.pages ?? 1) - removed);
    if (!document.document && !document.deck) return null;
    return Math.max(1, document.pageCount - removed);
  };

  const openExportDialog = (
    targetDocumentId = activeDocumentId,
    closeAfterSave = false,
  ) => {
    if (role !== "tutor") return;
    const target = openDocumentsRef.current.find((document) => document.id === targetDocumentId) ?? null;
    setExportDocumentId(targetDocumentId);
    setExportName(plainFileName(target?.name ?? documentName));
    setExportFrom("1");
    setExportTo(String(pagesToExport(target) ?? ""));
    setExportCloseAfterSave(closeAfterSave);
    setCloseDocumentId(null);
  };

  const exportTotal = pagesToExport(openDocuments.find((document) => document.id === exportDocumentId) ?? null);
  const exportRange = (() => {
    const from = exportFrom.trim() === "" ? 1 : Number(exportFrom);
    const to = exportTo.trim() === "" ? exportTotal ?? Infinity : Number(exportTo);
    if (!Number.isInteger(from) || from < 1 || to < from || !(Number.isInteger(to) || to === Infinity)) return null;
    return exportTotal !== null && to > exportTotal ? null : { from, to };
  })();
  const exportsPart = exportRange !== null && (exportRange.from > 1 || exportRange.to < (exportTotal ?? Infinity));

  const confirmExport = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const targetDocumentId = exportDocumentId;
    if (!targetDocumentId || exporting || !exportRange) return;

    setExporting(true);
    try {
      const exported = await exportAnnotatedPdf(targetDocumentId, exportName, exportRange);
      if (exported && exportCloseAfterSave) removeDocument(targetDocumentId);
      if (exported) {
        setExportDocumentId(null);
        setExportName("");
        setExportCloseAfterSave(false);
      }
    } finally {
      setExporting(false);
    }
  };

  const activeDeck =
    documentKind === "slides"
      ? openDocuments.find((document) => document.id === activeDocumentId)?.deck ?? null
      : null;
  // A student browsing freely sees each slide finished; otherwise the tutor's click.
  const shownSlideStep = role === "student" && studentViewMode === "free" ? Infinity : slideStep;
  const showThumbnails =
    thumbnailsVisible &&
    (documentKind === "pdf" || (documentKind === "slides" && Boolean(activeDeck))) &&
    pdfPagePreviews.length > 1;
  const remoteTyping = new Map(present.typing);
  const pageItems = useMemo(() => {
    const group = <T extends { documentId: string; page: number }>(items: T[]) => {
      const pages = new Map<number, T[]>();
      items.forEach((item) => {
        if (item.documentId !== activeDocumentId) return;
        const list = pages.get(item.page);
        if (list) list.push(item);
        else pages.set(item.page, [item]);
      });
      return pages;
    };
    return { annotations: group(annotations), images: group(images), textBoxes: group(textBoxes) };
  }, [activeDocumentId, annotations, images, textBoxes]);
  const allPages: RenderedPdfPage[] =
    (documentKind === "pdf" || documentKind === "slides") && pdfPagePreviews.length > 0
      ? pdfPagePreviews
      : Array.from({ length: documentKind === "blank" ? activePaper.pages : 1 }, (_, index) => ({
          page: index + 1,
          src: "",
          width: paperSize.width,
          height: paperSize.height,
        }));
  const pageEntries = removedPages.length > 0 ? allPages.filter((entry) => !removedPages.includes(entry.page)) : allPages;
  // Slides are never zoom-followed: each person zooms freely, and only the
  // slide and its animation step follow the tutor.
  const isFollowing = role === "student" && studentViewMode === "follow" && documentKind !== "slides";
  const followTarget =
    followView && followView.documentId === activeDocumentId ? followView : null;
  const followPage =
    pageEntries.find((entry) => entry.page === (followTarget?.page ?? pageNumber)) ??
    pageEntries.find((entry) => entry.page === pageNumber) ??
    pageEntries[0];
  const followArea = followTarget ?? { x: 0, y: 0, w: 1, h: 1 };
  const followAspect = followPage ? followPage.height / Math.max(1, followPage.width) : 1.414;
  const followLayout = isFollowing
    ? computeFollowLayout(followArea, stageSize, followAspect, followZoom, followPan)
    : null;
  useEffect(() => {
    followLockedRef.current = isFollowing;
  });
  useEffect(() => {
    followInputsRef.current = isFollowing
      ? { view: followArea, aspect: followAspect, zoom: followZoom, layout: followLayout }
      : null;
  });
  const paperStackTransform = followLayout
    ? `translate(${followLayout.x}px, ${followLayout.y}px) scale(${followLayout.scale})`
    : undefined;
  // Page width at 100% is the stage's width (up to the page's natural
  // width); zoom multiplies it and the stage scrolls both ways.
  // Slides fill the screen (one at a time); pages fit the width, up to their natural size.
  const basePageWidth =
    stageSize.width <= 0
      ? FOLLOW_PAGE_WIDTH
      : activeDeck
        ? Math.max(200, Math.min(stageSize.width - 28, (stageSize.height - 24) * (activeDeck.width / activeDeck.height)))
        : Math.min(FOLLOW_PAGE_WIDTH, stageSize.width - 36);
  const boardPageWidth = Math.max(200, basePageWidth * zoom);
  const documentPendingClose = closeDocumentId
    ? openDocuments.find((document) => document.id === closeDocumentId) ?? null
    : null;
  const documentPendingExport = exportDocumentId
    ? openDocuments.find((document) => document.id === exportDocumentId) ?? null
    : null;
  const isUnjoinedStudent = role === "student" && sessionCode === "------";
  const connectionDescription =
    connectionStatus === "connected"
      ? peerTransport === "browser"
        ? `${peerCount} peer${peerCount === 1 ? "" : "s"} connected in another browser tab.`
        : `${peerCount} peer${peerCount === 1 ? "" : "s"} connected directly over WebRTC.`
      : connectionStatus === "offline"
        ? "Peer pairing is unavailable; local drawing still works."
        : isUnjoinedStudent
          ? "Enter your tutor’s session code to join the board."
          : role === "student"
            ? "Your board is open. Waiting for the tutor to connect."
            : "Room is open. Waiting for a student to join.";
  // Who is on the other end, from the presence each device sends.
  const studentHere = present.student;
  const otherTutorDevice = secondDevice ? "main" : "second";
  const otherTutorHere = present[otherTutorDevice];
  const connectedParties =
    role === "student"
      ? present.tutor
        ? ["Tutor"]
        : []
      : [
          ...(studentHere ? ["Student"] : []),
          ...(otherTutorHere ? [otherTutorDevice === "second" ? "Second device" : "Main device"] : []),
        ];
  const connectionLabel = isUnjoinedStudent
    ? "Enter code"
    : connectionStatus === "connected"
      ? connectedParties.length > 0
        ? `${connectedParties.map((party, index) => (index === 0 ? party : party.toLowerCase())).join(" + ")} connected`
        : "Connected"
      : connectionStatus === "offline"
        ? "Offline"
        : connectionStatus === "starting"
          ? "Connecting"
          : role === "student"
            ? "Waiting for tutor"
            : "Waiting for student";
  const connectionTitle =
    connectionStatus === "connected" && role === "tutor" && !studentHere
      ? `${connectionDescription} The student is not connected.`
      : connectionDescription;
  const showDetails = role === "tutor" && detailsVisible;
  const documentTabs = openDocuments;
  const studentLocked = role === "student" && studentViewMode === "follow";
  const pageNav = (
    <div className="page-nav" role="group" aria-label="Pages">
      {(documentKind === "pdf" || documentKind === "slides") && pageCount > 1 ? (
        <button
          className={`icon-button ${thumbnailsVisible ? "icon-button--active" : ""}`}
          type="button"
          aria-label={thumbnailsVisible ? "Hide page thumbnails" : "Show page thumbnails"}
          aria-pressed={thumbnailsVisible}
          title={thumbnailsVisible ? "Hide page thumbnails" : "Show page thumbnails"}
          onClick={() => setThumbnailsVisible((visible) => !visible)}
        >
          <Icon name="pages" />
        </button>
      ) : null}
      <button
        className="icon-button"
        type="button"
        aria-label="Previous page"
        disabled={pageLabel(pageNumber) <= 1 || studentLocked}
        onClick={() => updatePage(pageNumber - 1)}
      >
        <Icon name="chevron-left" />
      </button>
      <span className="page-count mono">
        <strong>{pageLabel(pageNumber)}</strong>
        <span>/ {shownPageCount}</span>
      </span>
      <button
        className="icon-button"
        type="button"
        aria-label="Next page"
        disabled={pageLabel(pageNumber) >= shownPageCount || studentLocked}
        onClick={() => updatePage(pageNumber + 1)}
      >
        <Icon name="chevron-right" />
      </button>
      {role === "tutor" && documentKind !== "sample" ? (
        <button
          className="icon-button"
          type="button"
          aria-label="Delete this page"
          title={removedPages.length > 0 ? "Delete this page, or bring deleted pages back" : "Delete this page"}
          disabled={shownPageCount <= 1 && removedPages.length === 0}
          onClick={() => setDeletePageOpen(true)}
        >
          <Icon name="trash" />
        </button>
      ) : null}
    </div>
  );
  const zoomControls = (
    <div className="zoom-controls" role="group" aria-label="Zoom">
      <button
        className="icon-button"
        type="button"
        aria-label="Zoom out"
        title="Zoom out"
        disabled={isFollowing ? followZoom <= 1.001 : zoom <= BOARD_MIN_ZOOM + 0.001}
        onClick={() => (isFollowing ? zoomFollowView(1 / 1.25) : zoomBoard((current) => current / 1.15))}
      >
        <Icon name="minus" />
      </button>
      <button
        className="zoom-label mono"
        type="button"
        title={isFollowing ? "Your zoom on top of the tutor's view · tap to reset" : "Tap to reset to 100%"}
        onClick={() => (isFollowing ? resetFollowView() : zoomBoard(() => 1))}
      >
        {Math.round((isFollowing ? followZoom : zoom) * 100)}%
      </button>
      <button
        className="icon-button"
        type="button"
        aria-label="Zoom in"
        title="Zoom in"
        disabled={isFollowing ? followZoom >= FOLLOW_MAX_ZOOM - 0.001 : zoom >= BOARD_MAX_ZOOM - 0.001}
        onClick={() => (isFollowing ? zoomFollowView(1.25) : zoomBoard((current) => current * 1.15))}
      >
        <Icon name="plus" />
      </button>
    </div>
  );
  const referenceTableButton = (
    <button
      className={`bar-button ${referenceOpen ? "bar-button--active" : ""}`}
      type="button"
      aria-expanded={referenceOpen}
      aria-controls="reference-window"
      onClick={() => setReferenceOpen((open) => !open)}
      title={referenceOpen ? "Close the AQA periodic table and data booklet" : "AQA periodic table and data booklet"}
    >
      <Icon name="table" />
      <span>Periodic table</span>
    </button>
  );

  if (isUnjoinedStudent) {
    return (
      <main className="board-shell join-shell">
        <section className="join-gate" aria-label="Join tutoring session">
          <span className="eyebrow">STUDENT VIEW</span>
          <h1>Join your tutoring board</h1>
          <p>{notice || "Enter the session code from your tutor."}</p>
          <form className="join-form" onSubmit={joinSession}>
            <label htmlFor="join-code">Session code</label>
            <input
              id="join-code"
              value={joinCode}
              onChange={(event) => setJoinCode(event.target.value.toUpperCase())}
              placeholder="ABC123"
              autoComplete="off"
              maxLength={8}
              autoFocus
            />
            <button className="toolbar-button toolbar-button--join" type="submit">Join session</button>
          </form>
        </section>
      </main>
    );
  }

  return (
    <main className="board-shell">
      <div className={`board-layout ${showDetails ? "" : "board-layout--focused"}`}>
        {showDetails ? (
        <aside className="board-sidebar">
          <div className="sidebar-block sidebar-block--session">
            <div className="sidebar-label">
              <span>SESSION</span>
              <span className="mono">01</span>
            </div>
            <div
              className="session-code"
              aria-label={`Session code ${sessionCode}`}
            >
              {sessionCode.split("").map((character, index) => (
                <span key={`${character}-${index}`}>{character}</span>
              ))}
            </div>
            <label className="student-picker">
              <span>Student</span>
              <select
                value={currentStudent?.id ?? "quick"}
                onChange={(event) => selectStudent(event.target.value)}
                aria-label="Choose which student's board to open"
              >
                <option value="quick">Quick session</option>
                {students.map((student) => (
                  <option key={student.id} value={student.id}>
                    {student.name}
                  </option>
                ))}
              </select>
            </label>
            <form className="student-add" onSubmit={addStudent}>
              <input
                value={newStudentName}
                onChange={(event) => setNewStudentName(event.target.value)}
                placeholder="Add a student…"
                aria-label="New student name"
                maxLength={40}
              />
              <button type="submit" disabled={!newStudentName.trim()} aria-label="Add student">
                <Icon name="plus" />
              </button>
            </form>
            <p className="session-helper">
              {secondDevice
                ? "This is your second tutor device. It shares the board with your other device; your saved lesson lives there."
                : currentStudent
                ? `${currentStudent.name}'s link never changes and always reopens their board.`
                : "Share this code with your student. Save a student to give them a permanent link."}
            </p>
            <button className="outline-button" type="button" onClick={() => void copyInvite()}>
              <Icon name="share" />
              Copy invite link
            </button>
            {secondDevice ? null : (
              <button className="outline-button" type="button" onClick={() => openInvite("device")}>
                <Icon name="plus" />
                Add another tutor device
              </button>
            )}
            <button className="outline-button" type="button" onClick={regenerateSessionCode}>
              <Icon name="refresh" />
              Regenerate code
            </button>
          </div>

          <div className="sidebar-block">
            <div className="sidebar-label">
              <span>DOCUMENT</span>
              <span className="mono">{documentKind === "sample" ? "SAMPLE" : "READY"}</span>
            </div>
            {role === "tutor" ? (
              <label className="upload-button">
                <Icon name="upload" />
                <span>{pdfLoading ? "Opening…" : "Open PDF or slides"}</span>
                <input
                  type="file"
                  accept={`application/pdf,.pdf,.pptx,${PPTX_TYPE}`}
                  onChange={handleFileChange}
                />
              </label>
            ) : (
              <div className="document-lock">
                <span>DOCUMENT CONTROLLED BY TUTOR</span>
                <small>Shared files appear here automatically.</small>
              </div>
            )}
            <div className="file-status">
              <span className="file-status__icon" aria-hidden="true">
                <Icon name="grid" />
              </span>
              <span>
                <strong>{documentName}</strong>
                <small>
                  {documentKind === "pdf"
                    ? `${shownPageCount} ${shownPageCount === 1 ? "page" : "pages"}`
                    : documentKind === "slides"
                      ? `${shownPageCount} ${shownPageCount === 1 ? "slide" : "slides"}`
                    : documentKind === "blank"
                      ? "Blank notes page"
                      : "Starter worksheet"}
                </small>
              </span>
            </div>
            {pdfError ? <p className="error-text">{pdfError}</p> : null}
          </div>

          <div className="sidebar-block sidebar-block--people">
            <div className="sidebar-label">
              <span>PEOPLE</span>
              <span className="mono">{role === "tutor" ? "YOU" : "GUEST"}</span>
            </div>
            <div className="person-row">
              <span className="avatar avatar--tutor">AR</span>
              <span>
                <strong>Arafat</strong>
                <small>Tutor · you</small>
              </span>
              <span className="presence" aria-label="Present" />
            </div>
            <div className="person-row person-row--muted">
              <span className="avatar avatar--student">ST</span>
              <span>
                <strong>{currentStudent?.name ?? "Student"}</strong>
                <small>{connectionStatus === "connected" ? "Connected live" : "Waiting to join"}</small>
              </span>
              <span
                className={`presence ${connectionStatus === "connected" ? "" : "presence--empty"}`}
                aria-label={connectionStatus === "connected" ? "Connected" : "Not connected"}
              />
            </div>
          </div>

        </aside>
        ) : null}

        <section className="board-main" aria-label="Tutoring document workspace">
          <div className="document-tabbar">
            <div className="document-tabbar__tabs" role="tablist" aria-label="Open documents">
              {documentTabs.map((document) => (
                <div
                  key={document.id}
                  className={`document-tabbar__tab ${document.id === activeDocumentId ? "document-tabbar__tab--active" : ""}`}
                  title={document.name}
                >
                  <button
                    className="document-tabbar__tab-main"
                    type="button"
                    role="tab"
                    aria-selected={document.id === activeDocumentId}
                    disabled={role !== "tutor"}
                    onClick={() => activateDocument(document.id)}
                  >
                    <span className="document-tabbar__dot" aria-hidden="true" />
                    <span className="document-tabbar__name">{document.name}</span>
                    <span className="document-tabbar__role">
                      {document.kind === "blank" ? "NOTES" : document.kind === "pdf" ? "PDF" : document.kind === "slides" ? "SLIDES" : "SAMPLE"}
                    </span>
                  </button>
                  {role === "tutor" ? (
                    <button
                      className="document-tabbar__tab-close"
                      type="button"
                      aria-label={`Close ${document.name}`}
                      onClick={() => requestCloseDocument(document.id)}
                    >
                      <Icon name="x" />
                    </button>
                  ) : null}
                </div>
              ))}
              {role === "tutor" ? (
                <>
                  <label className="document-tabbar__add" title="Open another PDF or PowerPoint">
                    <Icon name="upload" />
                    <span>Open</span>
                    <input
                      type="file"
                      accept={`application/pdf,.pdf,.pptx,${PPTX_TYPE}`}
                      onChange={handleFileChange}
                    />
                  </label>
                  <button
                    className="document-tabbar__add"
                    type="button"
                    onClick={createBlankDocument}
                    title="Add a blank notes page"
                  >
                    <Icon name="plus" />
                    <span>Blank</span>
                  </button>
                </>
              ) : null}
            </div>
            <div className="document-tabbar__actions">
              {role === "student" ? (
                <>
                  {pageNav}
                  {zoomControls}
                  {referenceTableButton}
                  <button
                    className="bar-button"
                    type="button"
                    aria-expanded={joinPromptVisible}
                    onClick={() => setJoinPromptVisible((visible) => !visible)}
                    title="Enter a session code to reconnect or join a different lesson"
                  >
                    <Icon name="refresh" />
                    <span>{connectionStatus === "connected" ? "Change code" : "Reconnect"}</span>
                  </button>
                </>
              ) : null}
              <span
                className="header-status document-tabbar__status"
                title={connectionTitle}
                aria-label={`Connection status: ${connectionLabel}. ${connectionDescription}`}
              >
                <span
                  className={`status-dot ${connectionStatus === "offline" ? "status-dot--offline" : connectionStatus === "connected" ? "" : "status-dot--waiting"}`}
                />
                <span>{connectionLabel}</span>
              </span>
              <button
                className="bar-button"
                type="button"
                onClick={() => void hardRefresh()}
                title="Save and reload a fresh copy of the board"
              >
                <Icon name="refresh" />
                <span>Refresh</span>
              </button>
              {role === "tutor" || rolePreviewActive ? (
                <div className="role-switch" role="group" aria-label="Switch board view">
                  <button
                    className={role === "tutor" ? "role-switch__active" : ""}
                    type="button"
                    aria-pressed={role === "tutor"}
                    disabled={role === "student" && !rolePreviewActive}
                    title="Switch to tutor view"
                    onClick={() => switchRole("tutor")}
                  >
                    Tutor
                  </button>
                  <button
                    className={role === "student" ? "role-switch__active" : ""}
                    type="button"
                    aria-pressed={role === "student"}
                    onClick={() => switchRole("student")}
                  >
                    Student
                  </button>
                </div>
              ) : null}
            </div>
          </div>

          {role === "tutor" ? (
            <div className="board-bar board-bar--nav" role="toolbar" aria-label="Pages and lesson">
              <div className="board-bar__side">
                <button
                  className={`icon-button ${detailsVisible ? "icon-button--active" : ""}`}
                  type="button"
                  aria-pressed={detailsVisible}
                  aria-label={detailsVisible ? "Hide tutor details" : "Show tutor details"}
                  title={detailsVisible ? "Hide tutor details" : "Show tutor details"}
                  onClick={() => setDetailsVisible((visible) => !visible)}
                >
                  <Icon name="sidebar" />
                </button>
                {pageNav}
                {documentKind === "blank" ? (
                  <>
                    <button
                      className="bar-button"
                      type="button"
                      onClick={addBlankPage}
                      title="Add a page to these notes"
                    >
                      <Icon name="plus" />
                      <span>Page</span>
                    </button>
                    <select
                      className="toolbar-select"
                      aria-label="Paper style"
                      value={activePaper.style}
                      onChange={(event) => updatePaper({ style: event.target.value as PaperStyle })}
                    >
                      <option value="plain">Plain</option>
                      <option value="lined">Lined</option>
                      <option value="grid">Squared</option>
                      <option value="graph">Graph</option>
                    </select>
                  </>
                ) : null}
              </div>
              <div className="board-bar__center">
                <div className="document-tabbar__mode-switch" role="group" aria-label="Student page access">
                  <button
                    className={studentViewMode === "follow" ? "document-tabbar__mode--active" : ""}
                    type="button"
                    aria-pressed={studentViewMode === "follow"}
                    onClick={() => updateStudentViewMode("follow")}
                    title="Keep the student on your current page and view"
                  >
                    Follow tutor
                  </button>
                  <button
                    className={studentViewMode === "free" ? "document-tabbar__mode--active" : ""}
                    type="button"
                    aria-pressed={studentViewMode === "free"}
                    onClick={() => updateStudentViewMode("free")}
                    title="Let the student browse pages independently"
                  >
                    Free
                  </button>
                </div>
                {secondDevice || secondDeviceJoined ? (
                  <>
                    {mirrorTutors || studentViewMode === "free" ? null : (
                      <div className="document-tabbar__mode-switch" role="group" aria-label="Device the student follows">
                        <button
                          className={followDevice === "main" ? "document-tabbar__mode--active" : ""}
                          type="button"
                          aria-pressed={followDevice === "main"}
                          onClick={() => updateFollowDevice("main")}
                          title="The student follows your main device"
                        >
                          {secondDevice ? "Main device" : "This device"}
                        </button>
                        <button
                          className={followDevice === "second" ? "document-tabbar__mode--active" : ""}
                          type="button"
                          aria-pressed={followDevice === "second"}
                          onClick={() => updateFollowDevice("second")}
                          title="The student follows your second device"
                        >
                          {secondDevice ? "This device" : "Other device"}
                        </button>
                      </div>
                    )}
                    <label className="board-bar__check" title="Both of your devices show the same view; the one you use leads">
                      <input
                        type="checkbox"
                        checked={mirrorTutors}
                        onChange={(event) => updateMirrorTutors(event.target.checked)}
                      />
                      <span>Mirror devices</span>
                    </label>
                  </>
                ) : null}
                {studentViewMode === "free" ? (
                  <button
                    className="bar-button bar-button--accent"
                    type="button"
                    onClick={bringStudentHere}
                    title="Jump the student to the page you are on"
                  >
                    <Icon name="users" />
                    <span>Bring here</span>
                  </button>
                ) : null}
              </div>
              <div className="board-bar__side board-bar__side--end">
                {zoomControls}
                <span className="toolbar-separator" aria-hidden="true" />
                <button className="bar-button" type="button" onClick={() => void openLessons()} title="Reopen an earlier lesson">
                  <Icon name="bookmark" />
                  <span>Lessons</span>
                </button>
                <button className="bar-button" type="button" onClick={() => openInvite("student")} title="Show the invite link and QR code">
                  <Icon name="share" />
                  <span>Invite</span>
                </button>
                {referenceTableButton}
                <button
                  className="bar-button"
                  type="button"
                  disabled={documentKind === "sample"}
                  onClick={() => openExportDialog()}
                  title={
                    documentKind === "sample"
                      ? "The sample worksheet is not an exportable PDF"
                      : "Export annotated PDF"
                  }
                >
                  <Icon name="download" />
                  <span>Export</span>
                </button>
                <button className="bar-button" type="button" disabled={!canEdit} onClick={clearPage} title="Clear everything on this page">
                  <Icon name="x" />
                  <span>Clear</span>
                </button>
              </div>
            </div>
          ) : null}

          <div className="board-bar board-bar--tools" role="toolbar" aria-label="Annotation tools">
            <div className="board-bar__side">
              <div className="history-buttons" role="group" aria-label="Undo and redo">
                <button
                  className="icon-button"
                  type="button"
                  aria-label="Undo"
                  title="Undo (⌘Z)"
                  disabled={!canEdit || historySize.undo === 0}
                  onClick={undo}
                >
                  <Icon name="undo" />
                </button>
                <button
                  className="icon-button"
                  type="button"
                  aria-label="Redo"
                  title="Redo (⇧⌘Z)"
                  disabled={!canEdit || historySize.redo === 0}
                  onClick={redo}
                >
                  <Icon name="redo" />
                </button>
              </div>
            </div>

            <div className="board-bar__center tool-selector tool-selector--inline" role="group" aria-label="Tools">
              <ToolButton compact shortcut="P" active={visibleTool === "pen"} label="Pen" name="pen" disabled={!canEdit} onClick={() => setActiveTool("pen")} />
              <ToolButton compact shortcut="E" active={visibleTool === "eraser"} label="Eraser" name="eraser" disabled={!canEdit} onClick={() => setActiveTool("eraser")} />
              <ToolButton compact shortcut="H" active={visibleTool === "highlighter"} label="Highlighter" name="highlighter" disabled={!canEdit} onClick={() => setActiveTool("highlighter")} />
              <ToolButton compact shortcut="S" active={visibleTool === "shape"} label="Shapes" name="shapes" disabled={!canEdit} onClick={() => setActiveTool("shape")} />
              <ToolButton compact shortcut="V" active={visibleTool === "select"} label="Lasso" name="lasso" onClick={() => setActiveTool("select")} />
              <ToolButton compact shortcut="T" active={visibleTool === "text"} label="Text" name="text" disabled={!canEdit} onClick={() => setActiveTool("text")} />
              {role === "tutor" ? (
                <ToolButton compact shortcut="L" active={visibleTool === "laser"} label="Laser" name="laser" disabled={!canEdit} onClick={() => setActiveTool("laser")} />
              ) : null}
            </div>

            <div className="board-bar__side board-bar__side--end toolbar-context" aria-label="Tool options">
              {visibleTool === "pen" ? (
                <div className="ink-options" aria-label="Pen thickness">
                  {[0.0015, 0.003, 0.0045].map((width) => (
                    <button
                      key={width}
                      className={`ink-width ${Math.abs(inkWidth - width) < 0.0002 ? "ink-width--active" : ""}`}
                      type="button"
                      aria-label={`Pen width ${width}`}
                      aria-pressed={Math.abs(inkWidth - width) < 0.0002}
                      disabled={!canEdit}
                      onClick={() => setInkWidth(width)}
                    >
                      <span style={{ width: `${5 + width * 1000}px`, height: `${width * 900}px` }} />
                    </button>
                  ))}
                </div>
              ) : null}
              {visibleTool === "shape" ? (
                <div className="eraser-modes shape-kinds" role="group" aria-label="Shape">
                  {([
                    ["arrow", "Arrow", "↗"],
                    ["line", "Line", "╱"],
                    ["rect", "Box", "□"],
                    ["ellipse", "Circle", "○"],
                  ] as const).map(([kind, label, glyph]) => (
                    <button
                      key={kind}
                      className={shapeKind === kind ? "eraser-mode--active" : ""}
                      type="button"
                      aria-label={label}
                      title={label}
                      aria-pressed={shapeKind === kind}
                      onClick={() => setShapeKind(kind)}
                    >
                      {glyph}
                    </button>
                  ))}
                </div>
              ) : null}
              {visibleTool === "highlighter" ? (
                <label className="toolbar-range" title="Highlighter width">
                  <span>Width</span>
                  <input
                    className="toolbar-slider"
                    type="range"
                    min="0.008"
                    max="0.052"
                    step="0.002"
                    value={highlighterWidth}
                    onChange={(event) => setHighlighterWidth(Number(event.target.value))}
                    disabled={!canEdit}
                  />
                </label>
              ) : null}
              {visibleTool === "eraser" ? (
                <>
                  <div className="eraser-modes" role="group" aria-label="Eraser mode">
                    <button
                      className={eraserMode === "standard" ? "eraser-mode--active" : ""}
                      type="button"
                      aria-pressed={eraserMode === "standard"}
                      onClick={() => setEraserMode("standard")}
                    >
                      Rub out
                    </button>
                    <button
                      className={eraserMode === "stroke" ? "eraser-mode--active" : ""}
                      type="button"
                      aria-pressed={eraserMode === "stroke"}
                      onClick={() => setEraserMode("stroke")}
                    >
                      Whole stroke
                    </button>
                  </div>
                  <label className="toolbar-range" title="Eraser size">
                    <span>Size</span>
                    <input
                      className="toolbar-slider"
                      type="range"
                      min="0.008"
                      max="0.065"
                      step="0.003"
                      value={eraserSize}
                      onChange={(event) => setEraserSize(Number(event.target.value))}
                      disabled={!canEdit}
                    />
                  </label>
                </>
              ) : null}
              {visibleTool === "laser" ? (
                <div className="laser-modes" role="group" aria-label="Laser pointer mode">
                  <button
                    className={laserMode === "line" ? "laser-mode--active" : ""}
                    type="button"
                    aria-pressed={laserMode === "line"}
                    onClick={() => setLaserMode("line")}
                  >
                    Trail
                  </button>
                  <button
                    className={laserMode === "dot" ? "laser-mode--active" : ""}
                    type="button"
                    aria-pressed={laserMode === "dot"}
                    onClick={() => setLaserMode("dot")}
                  >
                    Dot
                  </button>
                </div>
              ) : null}
              {visibleTool === "select" && !textOptionsVisible ? (
                <span className="toolbar-hint">
                  {selectedIds.length > 0 ? "Drag to move" : "Tap ink, text or a photo to select"}
                </span>
              ) : null}
              {textOptionsVisible ? (
                <div className="text-size-control" role="group" aria-label="Text size">
                  <button
                    type="button"
                    aria-label="Smaller text"
                    title="Smaller text"
                    disabled={!canEdit || textFontSize <= TEXT_SIZE_MIN}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => changeTextSize(-1)}
                  >
                    A<span aria-hidden="true">−</span>
                  </button>
                  <span className="mono" aria-live="polite">
                    {Math.round(textFontSize * 612)}pt
                  </span>
                  <button
                    type="button"
                    aria-label="Larger text"
                    title="Larger text"
                    disabled={!canEdit || textFontSize >= TEXT_SIZE_MAX}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => changeTextSize(1)}
                  >
                    A<span aria-hidden="true">+</span>
                  </button>
                  <button
                    className="text-bold-button"
                    type="button"
                    aria-label="Bold"
                    title="Bold the selected words, or the whole box (⌘B, or type **words**)"
                    disabled={!canEdit}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={toggleTextBold}
                  >
                    B
                  </button>
                  <button
                    type="button"
                    aria-label="Bullet points"
                    title="Bullet points (or type - and a space)"
                    disabled={!canEdit}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={toggleBullets}
                  >
                    •&thinsp;≡
                  </button>
                </div>
              ) : null}
              {textOptionsVisible ? (
                <div className="text-size-control" role="group" aria-label="Line spacing" title="Line spacing">
                  <button
                    type="button"
                    aria-label="Less line spacing"
                    title="Lines closer together"
                    disabled={!canEdit || lineSpacing <= LINE_SPACING_MIN}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => changeLineSpacing(lineSpacing - 0.05)}
                  >
                    ↕<span aria-hidden="true">−</span>
                  </button>
                  <input
                    className="mono"
                    inputMode="decimal"
                    aria-label="Line spacing"
                    title="Line spacing: type an exact value"
                    disabled={!canEdit}
                    value={lineSpacingDraft ?? lineSpacing.toFixed(2)}
                    onFocus={(event) => event.currentTarget.select()}
                    onChange={(event) => setLineSpacingDraft(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") event.currentTarget.blur();
                    }}
                    onBlur={() => {
                      const typed = Number((lineSpacingDraft ?? "").replace(",", "."));
                      if (typed > 0) changeLineSpacing(typed);
                      setLineSpacingDraft(null);
                    }}
                  />
                  <button
                    type="button"
                    aria-label="More line spacing"
                    title="Lines further apart"
                    disabled={!canEdit || lineSpacing >= LINE_SPACING_MAX}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => changeLineSpacing(lineSpacing + 0.05)}
                  >
                    ↕<span aria-hidden="true">+</span>
                  </button>
                </div>
              ) : null}
              {visibleTool === "pen" || visibleTool === "highlighter" || visibleTool === "shape" || textOptionsVisible ? (
                <div className="ink-options" aria-label="Ink colour">
                  {["#111111", "#0e8a5c", "#386b8c", "#d34e4e", "#d69a2d", "#242826"].map((color) => (
                    <button
                      key={color}
                      className={`ink-color ${inkColor === color ? "ink-color--active" : ""}`}
                      type="button"
                      aria-label={`Use ${color} ink`}
                      aria-pressed={inkColor === color}
                      disabled={!canEdit}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => {
                        if (textOptionsVisible) applyTextColor(color);
                        else setInkColor(color);
                      }}
                      style={{ "--ink-color": color } as CSSProperties}
                    />
                  ))}
                </div>
              ) : null}
              {visibleTool === "pen" || visibleTool === "shape" ? (
                <div className="tool-menu" ref={toolMenuRef}>
                  <button
                    className={`icon-button ${toolMenuOpen ? "icon-button--active" : ""}`}
                    type="button"
                    aria-label={visibleTool === "pen" ? "Pen settings" : "Shape settings"}
                    title={visibleTool === "pen" ? "Pen settings" : "Shape settings"}
                    aria-expanded={toolMenuOpen}
                    onClick={() => setToolMenuOpen((open) => !open)}
                  >
                    <Icon name="more" />
                  </button>
                  {toolMenuOpen ? (
                    <div className="tool-menu__panel" role="group" aria-label="Tool settings">
                      <label className="toolbar-range" title="Line thickness">
                        <span>Size</span>
                        <input
                          className="toolbar-slider"
                          type="range"
                          min="0.001"
                          max="0.016"
                          step="0.0005"
                          value={inkWidth}
                          onChange={(event) => setInkWidth(Number(event.target.value))}
                          disabled={!canEdit}
                        />
                      </label>
                      {visibleTool === "pen" ? (
                        <>
                          <label className="toolbar-toggle" title="Scribble quickly over ink or text to erase it">
                            <input
                              type="checkbox"
                              checked={scribbleEraseEnabled}
                              onChange={(event) => setScribbleEraseEnabled(event.target.checked)}
                            />
                            <span>Scribble to erase</span>
                          </label>
                          <label className="toolbar-toggle" title="Smooth out wobble and pixel steps in handwriting">
                            <input
                              type="checkbox"
                              checked={smoothingEnabled}
                              onChange={(event) => setSmoothingEnabled(event.target.checked)}
                            />
                            <span>Smooth strokes</span>
                          </label>
                        </>
                      ) : (
                        <span className="toolbar-hint">Hold ⇧ for straight lines and squares</span>
                      )}
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>
          </div>

          <div className="stage-row">
          {showThumbnails ? (
            <nav className="page-rail" aria-label="Pages">
              {pageEntries.map((preview) => (
                <button
                  key={preview.page}
                  type="button"
                  className={`page-rail__item ${preview.page === pageNumber ? "page-rail__item--active" : ""}`}
                  aria-label={`Go to page ${pageLabel(preview.page)}`}
                  aria-current={preview.page === pageNumber ? "page" : undefined}
                  disabled={role === "student" && studentViewMode === "follow"}
                  onClick={() => updatePage(preview.page)}
                >
                  {activeDeck && activeDeck.slides[preview.page - 1] ? (
                    <span className="page-rail__slide">
                      <SlideView deck={activeDeck} slide={activeDeck.slides[preview.page - 1]} step={Infinity} animate={false} />
                    </span>
                  ) : (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={preview.thumb ?? preview.src} alt="" draggable={false} decoding="async" />
                  )}
                  <span className="mono">{pageLabel(preview.page)}</span>
                </button>
              ))}
            </nav>
          ) : null}
          {activeDeck ? (
            <div className="slide-controls" role="group" aria-label="Slides">
              {role === "tutor" || studentViewMode === "free" ? (
                <button type="button" aria-label="Previous slide or animation" title="Back (←)" onClick={() => stepSlides(-1)}>
                  <Icon name="chevron-left" />
                </button>
              ) : null}
              <span className="mono">
                {pageLabel(pageNumber)} / {shownPageCount}
                {(() => {
                  const clicks = slideClicks(activeDeck.slides[pageNumber - 1] ?? activeDeck.slides[0]);
                  return clicks > 0 && Number.isFinite(shownSlideStep)
                    ? ` · ${Math.min(shownSlideStep, clicks)}/${clicks}`
                    : "";
                })()}
              </span>
              {role === "tutor" || studentViewMode === "free" ? (
                <button type="button" aria-label="Next animation or slide" title="Next (→ or Space)" onClick={() => stepSlides(1)}>
                  <Icon name="chevron-right" />
                </button>
              ) : null}
            </div>
          ) : null}
          <div
            className={`canvas-stage ${isFollowing ? "canvas-stage--follow" : ""} ${activeDeck ? "canvas-stage--slides" : ""}`}
            ref={stageRef}
            onPointerDownCapture={role === "tutor" ? claimStudentView : undefined}
            onWheelCapture={role === "tutor" ? claimStudentView : undefined}
            onScroll={handleStageScroll}
            onWheel={handleStageWheel}
            onKeyDown={handleStageKeyDown}
            onTouchStart={handleStageTouchStart}
            onTouchMove={handleStageTouchMove}
            onTouchEnd={handleStageTouchEnd}
            onTouchCancel={handleStageTouchEnd}
          >
            <canvas ref={canvasRef} className="pdf-render-cache" aria-hidden="true" />
            {role === "student" && (awaitingPdf || incomingProgress !== null) ? (
              <div className="pdf-incoming" role="status">
                <strong>
                  {(() => {
                    const what = incomingIsSlides ? "slides" : "PDF";
                    return incomingProgress !== null
                      ? `Receiving your tutor's ${what}… ${Math.round(incomingProgress * 100)}%`
                      : pdfLoading
                        ? `Opening your tutor's ${what}…`
                        : `Waiting for your tutor's ${what}…`;
                  })()}
                </strong>
                <span>Large files can take a minute on a slow connection.</span>
                {incomingProgress !== null ? (
                  <span className="pdf-incoming__bar">
                    <span style={{ width: `${Math.round(incomingProgress * 100)}%` }} />
                  </span>
                ) : null}
              </div>
            ) : null}
            {isFollowing && followZoom > 1.001 ? (
              <button className="follow-reset" type="button" onClick={resetFollowView}>
                <Icon name="users" />
                <span>Back to tutor&apos;s view</span>
              </button>
            ) : null}
            <div
              className={`paper-stack ${isFollowing ? "paper-stack--follow" : ""} ${activeDeck ? "paper-stack--slides" : ""}`}
              style={
                isFollowing
                  ? { transform: paperStackTransform }
                  : ({ "--paper-width": `${boardPageWidth}px` } as CSSProperties)
              }
            >
              {pageEntries.map((page) => {
                const pageTextBoxes = pageItems.textBoxes.get(page.page) ?? [];
                const aspect = page.height / page.width;
                const near =
                  Math.abs(pageLabel(page.page) - pageLabel(isFollowing ? followPage?.page ?? pageNumber : pageNumber)) <= PAGES_AROUND ||
                  pageTextBoxes.some((textBox) => textBox.id === editingTextId);
                // Far from view: keep its place, draw nothing.
                if (!near) {
                  return (
                    <article
                      key={`${activeDocumentId}-${page.page}`}
                      className={`paper-page ${isFollowing || activeDeck ? "paper-page--hidden" : ""}`}
                      data-page={page.page}
                      ref={(element) => {
                        if (element) pageElementsRef.current.set(page.page, element);
                        else pageElementsRef.current.delete(page.page);
                      }}
                      style={{ aspectRatio: `${page.width} / ${page.height}` }}
                    >
                      {page.thumb ? (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img className="pdf-page-image" src={page.thumb} alt="" draggable={false} decoding="async" />
                      ) : null}
                    </article>
                  );
                }
                const pageAnnotations = pageItems.annotations.get(page.page) ?? [];
                const pageImages = pageItems.images.get(page.page) ?? [];
                const selectionBounds =
                  page.page === pageNumber ? getSelectionBounds(page.page) : null;

                return (
                  <article
                    key={`${activeDocumentId}-${page.page}`}
                    className={`paper-page ${page.page === pageNumber ? "paper-page--active" : ""} ${(isFollowing && page.page !== followPage?.page) || (activeDeck && page.page !== pageNumber) ? "paper-page--hidden" : ""}`}
                    data-page={page.page}
                    ref={(element) => {
                      if (element) pageElementsRef.current.set(page.page, element);
                      else pageElementsRef.current.delete(page.page);
                    }}
                    style={{ aspectRatio: `${page.width} / ${page.height}` }}
                    onPointerMove={(event) => handlePagePointerMove(event, page.page)}
                    onPointerLeave={() => sendPresence({ visible: false }, true)}
                  >
                    {activeDeck && page.page === pageNumber && activeDeck.slides[page.page - 1] ? (
                      <SlideView deck={activeDeck} slide={activeDeck.slides[page.page - 1]} step={shownSlideStep} />
                    ) : null}
                    {documentKind === "pdf" && page.src ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img
                        className="pdf-page-image"
                        src={page.src}
                        alt={`PDF page ${pageLabel(page.page)}`}
                        draggable={false}
                        decoding="async"
                        style={page.thumb ? { background: `url(${page.thumb}) 0 0 / 100% 100% no-repeat` } : undefined}
                      />
                    ) : null}
                    {documentKind === "sample" && page.page === 1 ? (
                      <div className="sample-sheet" aria-label="Sample tutoring worksheet">
                        <div className="sample-sheet__header">
                          <span className="sample-sheet__label">PHYSICS / MECHANICS</span>
                          <span className="mono">01</span>
                        </div>
                        <div className="sample-sheet__rule" />
                        <p className="sample-sheet__kicker">Worked example</p>
                        <h2>A cyclist accelerates from rest.</h2>
                        <p className="sample-sheet__body">
                          If the acceleration is <em>2.4 m/s²</em> for <em>8 seconds</em>, what is the final velocity?
                        </p>
                        <div className="sample-sheet__equation">
                          <span>v = u + at</span>
                          <strong>v = 0 + (2.4 × 8)</strong>
                        </div>
                        <div className="sample-sheet__answer">
                          <span>FINAL VELOCITY</span>
                          <strong>19.2 m/s</strong>
                        </div>
                        <div className="sample-sheet__hint">
                          <span className="sample-sheet__hint-mark">+</span>
                          <span>Draw over this sheet, or open one of your own PDFs.</span>
                        </div>
                      </div>
                    ) : null}
                    {documentKind === "blank" ? (
                      <div
                        className={`blank-page blank-page--${activePaper.style}`}
                        aria-label="Blank notes page"
                      />
                    ) : null}

                    {pageTextBoxes.map((textBox) => {
                      const isEditing = editingTextId === textBox.id;
                      const isSelected = selectedIds.includes(textBox.id);
                      const isInteractive = canEdit && (activeTool === "text" || isEditing);
                      const remoteEditor = remoteTyping.get(textBox.id);
                      return (
                        <div
                          key={textBox.id}
                          data-text-id={textBox.id}
                          className={`page-text ${isSelected || isEditing ? "page-text--selected" : ""} ${isInteractive ? "page-text--interactive" : ""} ${isEditing ? "page-text--editing" : ""} ${!textBox.text && !isEditing ? "page-text--empty" : ""} ${remoteEditor ? `page-text--remote page-text--remote-${remoteEditor}` : ""}`}
                          data-remote-label={remoteEditor ? `${remoteEditor === "tutor" ? "Tutor" : "Student"} is typing…` : undefined}
                          style={{
                            color: textBox.color,
                            left: `${textBox.x * 100}%`,
                            top: `${textBox.y * 100}%`,
                            width: `${textBox.width * 100}%`,
                            fontSize: `${textBox.fontSize * 100}cqw`,
                            "--line-spacing": textBox.lineSpacing ?? LINE_SPACING,
                            pointerEvents: isInteractive ? "auto" : "none",
                          } as CSSProperties}
                          title={isInteractive && !isEditing ? "Click to edit · drag to move" : undefined}
                          onPointerDown={(event) => {
                            if (isEditing) return;
                            handleTextBoxPointerDown(event, textBox, "move");
                          }}
                          onPointerMove={handleTextBoxPointerMove}
                          onPointerUp={handleTextBoxPointerUp}
                          onPointerCancel={handleTextBoxPointerUp}
                          onClick={(event) => event.stopPropagation()}
                        >
                          {isEditing ? (
                            <div className="page-text__editor">
                              {/* The styled words show through the textarea, whose own text is invisible. */}
                              <div className="page-text__mirror" aria-hidden="true">
                                <RichText textBox={textBox} />{" "}
                              </div>
                              <textarea
                                ref={textEditorRef}
                                value={textBox.text}
                                rows={1}
                                spellCheck
                                onChange={(event) => {
                                  const { value, selectionStart } = event.target;
                                  const lineStart = value.lastIndexOf("\n", selectionStart - 1) + 1;
                                  // "- " or "* " at the start of a line becomes a bullet.
                                  if (selectionStart - lineStart === 2 && /^[-*] $/.test(value.slice(lineStart, selectionStart))) {
                                    replaceEditingText(
                                      textBox.id,
                                      value.slice(0, lineStart) + BULLET + value.slice(selectionStart),
                                      lineStart + BULLET.length,
                                    );
                                    return;
                                  }
                                  if (value.length > textBox.text.length && value[selectionStart - 1] === "*" && applyBoldMarkdown(textBox.id, value, selectionStart)) return;
                                  updateTextBox(textBox.id, value);
                                }}
                                onBlur={() => finishTextEditing(textBox.id)}
                                onPointerDown={(event) => event.stopPropagation()}
                                onKeyDown={(event) => {
                                  if (handleTextEditorKey(event, textBox.id)) return;
                                  if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === "b") {
                                    event.preventDefault();
                                    toggleTextBold();
                                    return;
                                  }
                                  if (
                                    event.key === "Escape" ||
                                    (event.key === "Enter" && (event.metaKey || event.ctrlKey))
                                  ) {
                                    event.preventDefault();
                                    event.currentTarget.blur();
                                  }
                                }}
                                placeholder="Type here…"
                                aria-label="Text annotation"
                              />
                            </div>
                          ) : (
                            <div className="page-text__content"><RichText textBox={textBox} /></div>
                          )}
                          {isInteractive && (isSelected || isEditing) ? (
                            <>
                              <span
                                className="page-text__grip"
                                role="button"
                                aria-label="Drag to move text"
                                title="Drag to move"
                                onPointerDown={(event) => handleTextBoxPointerDown(event, textBox, "move")}
                                onPointerMove={handleTextBoxPointerMove}
                                onPointerUp={handleTextBoxPointerUp}
                                onPointerCancel={handleTextBoxPointerUp}
                              >
                                <svg viewBox="0 0 10 16" aria-hidden="true">
                                  <circle cx="3" cy="3" r="1.3" /><circle cx="7" cy="3" r="1.3" />
                                  <circle cx="3" cy="8" r="1.3" /><circle cx="7" cy="8" r="1.3" />
                                  <circle cx="3" cy="13" r="1.3" /><circle cx="7" cy="13" r="1.3" />
                                </svg>
                              </span>
                              <span
                                className="page-text__resize"
                                role="button"
                                aria-label="Drag to change text width"
                                title="Drag to change width"
                                onPointerDown={(event) => handleTextBoxPointerDown(event, textBox, "resize")}
                                onPointerMove={handleTextBoxPointerMove}
                                onPointerUp={handleTextBoxPointerUp}
                                onPointerCancel={handleTextBoxPointerUp}
                              />
                              <button
                                className="page-text__delete"
                                type="button"
                                aria-label="Delete text"
                                title="Delete text"
                                onPointerDown={(event) => {
                                  event.stopPropagation();
                                  event.preventDefault();
                                }}
                                onClick={(event) => {
                                  event.stopPropagation();
                                  deleteTextBox(textBox.id);
                                }}
                              >
                                <Icon name="x" />
                              </button>
                            </>
                          ) : null}
                        </div>
                      );
                    })}

                    {pageImages.map((image) => (
                      // These images are local clipboard data URLs; next/image cannot optimize them.
                      // eslint-disable-next-line @next/next/no-img-element
                      <img
                        key={image.id}
                        className={`page-image ${selectedIds.includes(image.id) ? "page-image--selected" : ""}`}
                        src={image.src}
                        alt={image.name}
                        draggable={false}
                        style={{
                          left: `${image.x * 100}%`,
                          top: `${image.y * 100}%`,
                          width: `${image.width * 100}%`,
                          height: `${image.height * 100}%`,
                        }}
                      />
                    ))}

                    <svg
                      className="ink-layer"
                      viewBox={`0 0 ${INK_SCALE} ${INK_SCALE * (page.height / page.width)}`}
                      preserveAspectRatio="none"
                      aria-hidden="true"
                    >
                      <PageInk annotations={pageAnnotations} aspect={aspect} />
                      <LiveInk signal={liveSignal} ownId={activeStrokeId} laser={false} documentId={activeDocumentId} page={page.page} aspect={aspect} />
                      <DraftLayer
                        signal={draftSignal}
                        page={page.page}
                        aspect={aspect}
                        color={inkColor}
                        width={activeTool === "highlighter" ? highlighterWidth : inkWidth}
                        opacity={activeTool === "highlighter" ? 0.28 : 0.92}
                      />
                    </svg>
                    <svg
                      className={`annotation-layer ${visibleTool === "select" ? "annotation-layer--select" : ""} ${!canEdit ? "annotation-layer--readonly" : ""}`}
                      data-page={String(page.page)}
                      style={{
                        pointerEvents: canEdit ? "auto" : "none",
                        touchAction: penDetected ? "pan-x pan-y" : "none",
                      }}
                      viewBox="0 0 1 1"
                      preserveAspectRatio="none"
                      onPointerDown={handlePointerDown}
                      onPointerMove={handlePointerMove}
                      onPointerUp={handlePointerUp}
                      onPointerCancel={handlePointerUp}
                      onPointerLeave={handlePointerLeave}
                      onClick={handleTextPlacement}
                      onDoubleClick={handleAnnotationDoubleClick}
                      aria-label={`Annotation layer for page ${page.page}`}
                    >
                      {(selectedIds.length > 0
                        ? pageAnnotations.filter((annotation) => selectedIds.includes(annotation.id))
                        : []
                      ).map((annotation) => (
                        <g key={annotation.id}>
                          {getAnnotationSegments(annotation).map((segment, index) => (
                                <polyline
                                  key={`${annotation.id}-selection-${index}`}
                                  points={segment.map((point) => `${point.x},${point.y}`).join(" ")}
                                  fill="none"
                                  stroke="var(--accent)"
                                  strokeLinecap="round"
                                  strokeLinejoin="round"
                                  strokeWidth={annotation.width + 0.014}
                                  opacity={0.32}
                                />
                              ))}
                        </g>
                      ))}
                      {visibleTool === "eraser" ? (
                        <EraserCursor signal={eraserSignal} page={page.page} aspect={aspect} size={eraserSize} />
                      ) : null}
                      {lassoPoints.length >= 2 && page.page === pageNumber ? (
                        <polygon
                          className="lasso-preview"
                          points={lassoPoints.map((point) => `${point.x},${point.y}`).join(" ")}
                        />
                      ) : null}
                      {selectionBounds && canEdit && visibleTool === "select" && selectedIds.length > 0 ? (
                        <g className="selection-overlay">
                          <rect
                            className="selection-bounds"
                            x={selectionBounds.x}
                            y={selectionBounds.y}
                            width={selectionBounds.width}
                            height={selectionBounds.height}
                          />
                          <g
                            className="resize-handle"
                            data-page={String(page.page)}
                            onPointerDown={(event) => handleResizeStart(event, page.page)}
                            aria-label="Resize selection"
                            role="button"
                          >
                            <rect
                              className="resize-handle__hit"
                              x={selectionBounds.x + selectionBounds.width - 0.024}
                              y={selectionBounds.y + selectionBounds.height - 0.024}
                              width="0.028"
                              height="0.028"
                              rx="0.004"
                            />
                            <path
                              className="resize-handle__icon"
                              d={`M ${selectionBounds.x + selectionBounds.width - 0.014} ${selectionBounds.y + selectionBounds.height - 0.005} L ${selectionBounds.x + selectionBounds.width - 0.005} ${selectionBounds.y + selectionBounds.height - 0.005} L ${selectionBounds.x + selectionBounds.width - 0.005} ${selectionBounds.y + selectionBounds.height - 0.014} M ${selectionBounds.x + selectionBounds.width - 0.008} ${selectionBounds.y + selectionBounds.height - 0.008} L ${selectionBounds.x + selectionBounds.width - 0.005} ${selectionBounds.y + selectionBounds.height - 0.005}`}
                            />
                          </g>
                        </g>
                      ) : null}
                    </svg>
                    <svg
                      className="ink-layer laser-layer"
                      viewBox={`0 0 ${INK_SCALE} ${INK_SCALE * (page.height / page.width)}`}
                      preserveAspectRatio="none"
                      aria-hidden="true"
                    >
                      <LiveInk signal={liveSignal} ownId={activeStrokeId} laser documentId={activeDocumentId} page={page.page} aspect={aspect} />
                      <DraftLaser signal={draftLaserSignal} page={page.page} aspect={aspect} />
                    </svg>
                    <RemoteCursors signal={presenceSignal} documentId={activeDocumentId} page={page.page} />
                    {selectionBounds && selectedIds.length > 0 && canEdit && visibleTool === "select" ? (
                      <div className="selection-menu">
                        <span>Selected</span>
                        <button type="button" onClick={deleteSelection}>Delete</button>
                        <button type="button" onClick={() => setSelectedIds([])}>Done</button>
                      </div>
                    ) : null}
                  </article>
                );
              })}
            </div>
          </div>
          </div>

          {referenceOpen ? (
            <ReferenceWindow
              closeIcon={<Icon name="x" />}
              onClose={() => setReferenceOpen(false)}
              onAddToBoard={
                role === "tutor"
                  ? () => {
                      setReferenceOpen(false);
                      void openAqaChemistryBooklet();
                    }
                  : undefined
              }
            />
          ) : null}

          {joinPromptVisible && role === "student" ? (
            <form className="join-form join-form--toolbar" onSubmit={joinSession}>
              <label htmlFor="toolbar-join-code">Session code</label>
              <input
                id="toolbar-join-code"
                value={joinCode}
                onChange={(event) => setJoinCode(event.target.value.toUpperCase())}
                placeholder="ABC123"
                autoComplete="off"
                maxLength={8}
              />
              <button className="toolbar-button toolbar-button--join" type="submit">Join</button>
              <button className="icon-button" type="button" aria-label="Cancel joining" onClick={() => setJoinPromptVisible(false)}>
                <Icon name="x" />
              </button>
            </form>
          ) : null}
          {storageWarning ? (
            <div className="update-banner update-banner--warning" role="alert">
              <span>{storageWarning}</span>
              <button type="button" onClick={() => setStorageWarning("")}>OK</button>
            </div>
          ) : null}
          {updateAvailable && !storageWarning ? (
            <div className="update-banner" role="status">
              <span>A newer version of the board is available.</span>
              <button
                type="button"
                onClick={() => void hardRefresh()}
              >
                Reload
              </button>
            </div>
          ) : null}
          {debugEnabled ? (
            <div className={`debug-log ${debugOpen ? "" : "debug-log--closed"}`}>
              <div className="debug-log__head">
                <strong>
                  Connection log · {role} · {sessionCode} · {peerCount} connected via {peerTransport} ·
                  version {BUILD_ID.slice(0, 7)}
                </strong>
                <button type="button" onClick={() => setDebugOpen((open) => !open)}>
                  {debugOpen ? "Hide" : "Show"}
                </button>
              </div>
              {debugOpen ? (
                <pre>{debugLines.length ? debugLines.join("\n") : "Nothing yet."}</pre>
              ) : null}
            </div>
          ) : null}
          <div className="board-toast-region" aria-live="polite">
            {notice ? (
              <div className="board-toast" key={notice}>
                <span>{notice}</span>
                <button type="button" aria-label="Dismiss" onClick={() => setNotice("")}>
                  <Icon name="x" />
                </button>
              </div>
            ) : null}
          </div>
          {lessonsOpen && role === "tutor" ? (
            <div
              className="modal-backdrop"
              role="presentation"
              onClick={(event) => {
                if (event.target === event.currentTarget) setLessonsOpen(false);
              }}
            >
              <section
                className="confirm-dialog lessons-dialog"
                role="dialog"
                aria-modal="true"
                aria-labelledby="lessons-title"
              >
                <span className="eyebrow">LESSON HISTORY</span>
                <h2 id="lessons-title">Earlier lessons</h2>
                <p>Every lesson is saved in this browser, one entry per student per day.</p>
                {lessons.length === 0 ? (
                  <p className="lessons-dialog__empty">
                    No saved lessons yet. Anything you write on the board is saved automatically.
                  </p>
                ) : (
                  <ul className="lessons-list">
                    {lessons.map((lesson) => {
                      const inkCount = lesson.annotations.length;
                      const textCount = lesson.textBoxes.length;
                      const isCurrent = lesson.id === lessonIdFor(sessionCode);
                      return (
                        <li key={lesson.id} className="lessons-list__item">
                          <div className="lessons-list__main">
                            <input
                              className="lessons-list__title"
                              defaultValue={lesson.title}
                              aria-label="Lesson title"
                              onBlur={(event) => void renameLesson(lesson, event.target.value)}
                              onKeyDown={(event) => {
                                if (event.key === "Enter") event.currentTarget.blur();
                              }}
                            />
                            <small>
                              {lesson.studentName} ·{" "}
                              {new Date(lesson.startedAt).toLocaleDateString(undefined, {
                                weekday: "short",
                                day: "numeric",
                                month: "short",
                              })}{" "}
                              · {inkCount} ink · {textCount} text
                              {isCurrent ? " · today" : ""}
                            </small>
                          </div>
                          <div className="lessons-list__actions">
                            <button
                              className="toolbar-button toolbar-button--join"
                              type="button"
                              onClick={() => void openLesson(lesson)}
                            >
                              Open
                            </button>
                            <button
                              className={`toolbar-button ${confirmDeleteLessonId === lesson.id ? "toolbar-button--delete" : ""}`}
                              type="button"
                              onClick={() => void removeLesson(lesson)}
                            >
                              {confirmDeleteLessonId === lesson.id ? "Confirm" : "Delete"}
                            </button>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                )}
                <div className="confirm-dialog__actions">
                  <button className="toolbar-button" type="button" onClick={() => setLessonsOpen(false)}>
                    Close
                  </button>
                </div>
              </section>
            </div>
          ) : null}
          {inviteOpen && role === "tutor" ? (
            <div
              className="modal-backdrop"
              role="presentation"
              onClick={(event) => {
                if (event.target === event.currentTarget) setInviteOpen(false);
              }}
            >
              <section
                className="confirm-dialog invite-dialog"
                role="dialog"
                aria-modal="true"
                aria-labelledby="invite-title"
              >
                <div className="invite-dialog__targets" role="group" aria-label="Who is joining">
                  <button
                    type="button"
                    className={inviteTarget === "student" ? "invite-dialog__target--active" : ""}
                    aria-pressed={inviteTarget === "student"}
                    onClick={() => setInviteTarget("student")}
                  >
                    Student
                  </button>
                  <button
                    type="button"
                    className={inviteTarget === "device" ? "invite-dialog__target--active" : ""}
                    aria-pressed={inviteTarget === "device"}
                    onClick={() => setInviteTarget("device")}
                  >
                    Your other device
                  </button>
                </div>
                <h2 id="invite-title">Scan to join</h2>
                <p>
                  {inviteTarget === "device"
                    ? "Open this on your iPad or laptop to use both as the tutor. Both control the board; the student follows whichever you used last."
                    : "Point a phone or iPad camera at the code, or send the link."}
                </p>
                <div className="invite-dialog__qr">
                  <QrCode value={inviteUrl} size={208} />
                </div>
                <div className="invite-dialog__code mono" aria-label={`Session code ${sessionCode}`}>
                  {sessionCode}
                </div>
                <input
                  className="export-dialog__input"
                  readOnly
                  value={inviteUrl}
                  onFocus={(event) => event.currentTarget.select()}
                  aria-label="Invite link"
                />
                <div className="confirm-dialog__actions">
                  <button className="toolbar-button" type="button" onClick={() => setInviteOpen(false)}>
                    Close
                  </button>
                  <button className="toolbar-button toolbar-button--join" type="button" onClick={() => void copyInvite(inviteTarget)}>
                    <Icon name="share" />
                    Copy link
                  </button>
                </div>
              </section>
            </div>
          ) : null}
          {deletePageOpen && role === "tutor" ? (
            <div className="modal-backdrop" role="presentation">
              <section className="confirm-dialog" role="dialog" aria-modal="true" aria-labelledby="delete-page-title">
                <span className="eyebrow">DELETE PAGE</span>
                <h2 id="delete-page-title">
                  Delete page {pageLabel(pageNumber)} of {shownPageCount}?
                </h2>
                {(() => {
                  const thumb = pageEntries.find((entry) => entry.page === pageNumber)?.thumb;
                  // eslint-disable-next-line @next/next/no-img-element
                  return thumb ? <img className="delete-page__thumb" src={thumb} alt="" /> : null;
                })()}
                <p>
                  {shownPageCount <= 1
                    ? "This is the only page left, so it cannot be deleted."
                    : "It goes for your student too, and is left out when you export. You can bring it back from here, with its ink."}
                </p>
                <div className="confirm-dialog__actions">
                  {removedPages.length > 0 ? (
                    <button className="toolbar-button" type="button" onClick={restorePages}>
                      {removedPages.length === 1 ? "Bring back deleted page" : `Bring back ${removedPages.length} deleted pages`}
                    </button>
                  ) : null}
                  <button className="toolbar-button" type="button" onClick={() => setDeletePageOpen(false)}>
                    Cancel
                  </button>
                  <button
                    className="toolbar-button toolbar-button--join"
                    type="button"
                    disabled={shownPageCount <= 1}
                    onClick={deletePage}
                  >
                    <Icon name="trash" />
                    Delete page
                  </button>
                </div>
              </section>
            </div>
          ) : null}
          {documentPendingExport ? (
            <div className="modal-backdrop" role="presentation">
              <form
                className="confirm-dialog export-dialog"
                role="dialog"
                aria-modal="true"
                aria-labelledby="export-document-title"
                onSubmit={(event) => void confirmExport(event)}
              >
                <span className="eyebrow">EXPORT DOCUMENT</span>
                <h2 id="export-document-title">Export {documentPendingExport.name}</h2>
                <p>
                  {documentPendingExport.kind === "slides"
                    ? "Export every slide as a PDF page, with all animations shown and your ink, images, and text on top."
                    : "Export the original PDF with all saved ink, images, and text placed on top."}
                </p>
                <label className="export-dialog__label" htmlFor="export-file-name">
                  File name
                </label>
                <input
                  id="export-file-name"
                  className="export-dialog__input"
                  value={exportName}
                  onChange={(event) => setExportName(event.target.value)}
                  onFocus={(event) => {
                    // Ready to add to the end, such as a student's name.
                    const end = event.currentTarget.value.length;
                    event.currentTarget.setSelectionRange(end, end);
                  }}
                  placeholder={plainFileName(documentPendingExport.name)}
                  autoFocus
                  autoComplete="off"
                />
                <div className="export-dialog__pages" role="group" aria-label="Pages to export">
                  <span className="export-dialog__label">Pages</span>
                  <input
                    className="export-dialog__input"
                    inputMode="numeric"
                    aria-label="First page"
                    value={exportFrom}
                    onFocus={(event) => event.currentTarget.select()}
                    onChange={(event) => setExportFrom(event.target.value)}
                  />
                  <span>to</span>
                  <input
                    className="export-dialog__input"
                    inputMode="numeric"
                    aria-label="Last page"
                    placeholder="end"
                    value={exportTo}
                    onFocus={(event) => event.currentTarget.select()}
                    onChange={(event) => setExportTo(event.target.value)}
                  />
                  {exportTotal !== null ? <span>of {exportTotal}</span> : null}
                </div>
                {!exportRange ? (
                  <p className="confirm-dialog__hint" role="alert">
                    {exportTotal !== null ? `Choose pages between 1 and ${exportTotal}.` : "Choose a first and last page."}
                  </p>
                ) : exportCloseAfterSave && exportsPart ? (
                  <p className="confirm-dialog__hint">
                    Only these pages are kept. Closing the document removes the rest and their ink.
                  </p>
                ) : null}
                <div className="confirm-dialog__actions">
                  <button
                    className="toolbar-button"
                    type="button"
                    disabled={exporting}
                    onClick={() => {
                      setExportDocumentId(null);
                      setExportName("");
                      setExportCloseAfterSave(false);
                    }}
                  >
                    Cancel
                  </button>
                  <button className="toolbar-button toolbar-button--join" type="submit" disabled={exporting || pdfLoading || !exportRange}>
                    <Icon name="download" />
                    {exporting
                      ? "Exporting…"
                      : exportCloseAfterSave
                        ? "Export & close"
                        : "Export PDF"}
                  </button>
                </div>
              </form>
            </div>
          ) : null}
          {documentPendingClose ? (
            <div className="modal-backdrop" role="presentation">
              <section className="confirm-dialog" role="dialog" aria-modal="true" aria-labelledby="close-document-title">
                <span className="eyebrow">CLOSE DOCUMENT</span>
                <h2 id="close-document-title">Close {documentPendingClose.name}?</h2>
                <p>
                  This removes the document and all of its annotations from this board. Once closed, it cannot be reopened here.
                </p>
                <p className="confirm-dialog__hint">
                  {documentPendingClose.kind === "sample"
                    ? "This starter sheet is sample content; removing it does not affect your other documents."
                    : "Export an annotated PDF first if you want to keep a copy."}
                </p>
                <div className="confirm-dialog__actions">
                  <button className="toolbar-button" type="button" onClick={() => setCloseDocumentId(null)}>
                    Keep open
                  </button>
                  {documentPendingClose.kind !== "sample" ? (
                    <button className="toolbar-button toolbar-button--join" type="button" disabled={pdfLoading} onClick={() => openExportDialog(documentPendingClose.id, true)}>
                      <Icon name="download" />
                      Export &amp; close
                    </button>
                  ) : null}
                  <button className="toolbar-button toolbar-button--delete" type="button" onClick={() => removeDocument(documentPendingClose.id)}>
                    {documentPendingClose.kind === "sample" ? "Remove sample" : "Close without export"}
                  </button>
                </div>
              </section>
            </div>
          ) : null}
        </section>

        {showDetails ? (
        <aside className="board-inspector">
          <div className="inspector-heading">
            <div>
              <p className="eyebrow">Session control</p>
              <h2>Live state</h2>
            </div>
            <span
              className={`live-pulse ${connectionStatus === "offline" ? "live-pulse--offline" : ""}`}
              aria-label={connectionDescription}
            />
          </div>

          <div className="state-card">
            <div className="state-card__topline">
              <span className="eyebrow">CURRENT MODE</span>
              <span className="state-card__number mono">
                {role === "tutor" ? "T-01" : "S-01"}
              </span>
            </div>
            <strong>{role === "tutor" ? "Tutor workspace" : "Student workspace"}</strong>
            <p>
              {connectionDescription}
            </p>
          </div>

          <div className="inspector-block permissions-block">
            <div className="inspector-label">
              <span>{role === "tutor" ? "STUDENT ACCESS" : "ACCESS"}</span>
              <span className="mono">{studentCanEdit ? "EDIT" : "VIEW"}</span>
            </div>
            {role === "tutor" ? (
              <>
                <div className="permission-row">
                  <span>
                    <strong>Page access</strong>
                    <small>Choose how the student navigates.</small>
                  </span>
                  <div className="permission-switch" role="group" aria-label="Student page access">
                    <button
                      className={studentViewMode === "follow" ? "permission-switch__active" : ""}
                      type="button"
                      aria-pressed={studentViewMode === "follow"}
                      onClick={() => updateStudentViewMode("follow")}
                    >
                      Follow tutor
                    </button>
                    <button
                      className={studentViewMode === "free" ? "permission-switch__active" : ""}
                      type="button"
                      aria-pressed={studentViewMode === "free"}
                      onClick={() => updateStudentViewMode("free")}
                    >
                      Free navigation
                    </button>
                  </div>
                </div>
                <div className="permission-row">
                  <span>
                    <strong>Student editing</strong>
                    <small>Allow ink and image annotations.</small>
                  </span>
                  <div className="permission-switch" role="group" aria-label="Student editing access">
                    <button
                      className={studentCanEdit ? "permission-switch__active" : ""}
                      type="button"
                      aria-pressed={studentCanEdit}
                      onClick={() => updateStudentCanEdit(true)}
                    >
                      Can annotate
                    </button>
                    <button
                      className={!studentCanEdit ? "permission-switch__active" : ""}
                      type="button"
                      aria-pressed={!studentCanEdit}
                      onClick={() => updateStudentCanEdit(false)}
                    >
                      Read only
                    </button>
                  </div>
                </div>
              </>
            ) : (
              <p className="access-summary">
                {studentViewMode === "follow"
                  ? "Your page follows the tutor."
                  : "You can browse pages independently."} {studentCanEdit
                  ? "You can annotate the document."
                  : "The tutor has enabled read-only mode."}
              </p>
            )}
          </div>

          <div className="inspector-block">
            <div className="inspector-label">
              <span>SHORTCUTS</span>
              <span className="mono">KEYS</span>
            </div>
            <dl className="shortcut-list">
              <div><dt>V</dt><dd>Select</dd></div>
              <div><dt>T</dt><dd>Text</dd></div>
              <div><dt>P</dt><dd>Pen</dd></div>
              <div><dt>H</dt><dd>Highlighter</dd></div>
              <div><dt>S</dt><dd>Shapes</dd></div>
              <div><dt>E</dt><dd>Eraser</dd></div>
              <div><dt>L</dt><dd>Laser</dd></div>
              <div><dt>⌘Z</dt><dd>Undo · ⇧⌘Z redo</dd></div>
              <div><dt>⇧ drag</dt><dd>Straight line</dd></div>
              <div><dt>Scribble</dt><dd>A fast zig-zag back and forth over ink (6 or more swings) erases it</dd></div>
              <div><dt>⌘V</dt><dd>Paste a photo</dd></div>
              <div><dt>Esc</dt><dd>Finish text · clear selection</dd></div>
            </dl>
          </div>
        </aside>
        ) : null}
      </div>
    </main>
  );
}
