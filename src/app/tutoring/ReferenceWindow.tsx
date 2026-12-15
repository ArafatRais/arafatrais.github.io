"use client";

/*
 * The AQA periodic table and data booklet in a window that floats over the
 * board. It does not block the board: you can keep writing beside it. It is
 * private to the device it is opened on.
 *
 * The pages are drawn here rather than in an iframe, because iPad Safari shows
 * only the first page of an embedded PDF and offers no zoom.
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { PointerEvent, ReactNode } from "react";

const FILE = "/aqa-a-level-chemistry-insert.pdf";
const PERIODIC_TABLE_PAGE = 2;
const PLACE_KEY = "arafatrais-tutoring-reference-window";
const MIN_WIDTH = 280;
const MIN_HEIGHT = 220;
const MIN_ZOOM = 1;
const MAX_ZOOM = 6;
/** iPad Safari refuses canvases much larger than this many pixels. */
const MAX_CANVAS_PIXELS = 12_000_000;

type Place = { x: number; y: number; width: number; height: number };
type Viewport = { width: number; height: number };
type Page = {
  getViewport: (options: { scale: number }) => Viewport;
  render: (options: { canvas: HTMLCanvasElement; viewport: Viewport }) => {
    promise: Promise<void>;
    cancel: () => void;
  };
};

let pagesPromise: Promise<Page[]> | null = null;

function loadPages() {
  pagesPromise ??= (async () => {
    const pdfjs = (await import("pdfjs-dist/legacy/build/pdf.mjs")) as unknown as typeof import("pdfjs-dist/build/pdf.mjs");
    pdfjs.GlobalWorkerOptions.workerSrc = new URL(
      "pdfjs-dist/legacy/build/pdf.worker.mjs",
      import.meta.url,
    ).toString();
    const response = await fetch(FILE);
    if (!response.ok) throw new Error("The booklet could not be downloaded.");
    const document = await pdfjs.getDocument({ data: await response.arrayBuffer() }).promise;
    return Promise.all(
      Array.from({ length: document.numPages }, (_, index) => document.getPage(index + 1)),
    ) as unknown as Promise<Page[]>;
  })();
  // A failed download can be tried again by reopening the window.
  pagesPromise.catch(() => {
    pagesPromise = null;
  });
  return pagesPromise;
}

const between = (value: number, low: number, high: number) => Math.min(Math.max(low, high), Math.max(low, value));

/** Keeps the window's size sensible and its title bar within reach. */
function fitPlace(place: Place): Place {
  const width = between(place.width, MIN_WIDTH, window.innerWidth - 8);
  const height = between(place.height, MIN_HEIGHT, window.innerHeight - 8);
  return {
    width,
    height,
    x: between(place.x, 80 - width, window.innerWidth - 80),
    y: between(place.y, 0, window.innerHeight - 44),
  };
}

/** The whole window on screen, so its close button can always be reached. */
function showWhole(place: Place): Place {
  const fitted = fitPlace(place);
  return {
    ...fitted,
    x: between(fitted.x, 0, window.innerWidth - fitted.width),
    y: between(fitted.y, 0, window.innerHeight - fitted.height),
  };
}

function firstPlace(): Place {
  try {
    const saved = JSON.parse(window.localStorage.getItem(PLACE_KEY) ?? "null") as Place | null;
    if (saved && [saved.x, saved.y, saved.width, saved.height].every(Number.isFinite)) return showWhole(saved);
  } catch {
    // Fall through to the usual place.
  }
  const width = Math.min(620, window.innerWidth - 24);
  const height = Math.min(520, window.innerHeight - 120);
  return showWhole({ x: window.innerWidth - width - 24, y: 96, width, height });
}

function PageCanvas({ page, width, number }: { page: Page; width: number; number: number }) {
  const holderRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [near, setNear] = useState(false);
  const natural = page.getViewport({ scale: 1 });

  useEffect(() => {
    const holder = holderRef.current;
    if (!holder) return;
    const observer = new IntersectionObserver(([entry]) => setNear(entry.isIntersecting), {
      root: holder.closest(".reference-window__body"),
      rootMargin: "200px",
    });
    observer.observe(holder);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    if (!near) {
      // Give the memory back while the page is out of sight.
      canvas.width = 0;
      return;
    }
    let task: ReturnType<Page["render"]> | null = null;
    let cancelled = false;
    // While zooming, the last drawing is stretched; redraw once it settles.
    const timer = window.setTimeout(() => {
      const size = page.getViewport({ scale: 1 });
      const scale = Math.min(
        (width / size.width) * Math.min(window.devicePixelRatio || 1, 2),
        Math.sqrt(MAX_CANVAS_PIXELS / (size.width * size.height)),
      );
      const viewport = page.getViewport({ scale });
      // Draw aside and swap, so the page never flashes blank.
      const next = window.document.createElement("canvas");
      next.width = Math.round(viewport.width);
      next.height = Math.round(viewport.height);
      task = page.render({ canvas: next, viewport });
      task.promise
        .then(() => {
          if (cancelled) return;
          canvas.width = next.width;
          canvas.height = next.height;
          canvas.getContext("2d")?.drawImage(next, 0, 0);
          next.width = 0;
        })
        .catch(() => undefined);
    }, 120);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      task?.cancel();
    };
  }, [near, page, width]);

  return (
    <div
      ref={holderRef}
      className="reference-window__page"
      data-reference-page={number}
      style={{ width, height: (width * natural.height) / natural.width }}
    >
      <canvas ref={canvasRef} role="img" aria-label={`Data booklet page ${number}`} />
    </div>
  );
}

export function ReferenceWindow({
  onClose,
  onAddToBoard,
  closeIcon,
}: {
  onClose: () => void;
  /** Opens the booklet as a document to write on; tutors only. */
  onAddToBoard?: () => void;
  closeIcon: ReactNode;
}) {
  const [place, setPlace] = useState<Place>(firstPlace);
  const [pages, setPages] = useState<Page[]>([]);
  const [failed, setFailed] = useState(false);
  const [zoom, setZoom] = useState(1);
  const [bodyWidth, setBodyWidth] = useState(0);
  const bodyRef = useRef<HTMLDivElement>(null);
  const zoomRef = useRef(1);
  const anchorRef = useRef<{ x: number; y: number; ratio: number } | null>(null);
  const gestureRef = useRef<{ pointerId: number; edge: string; x: number; y: number; start: Place } | null>(null);
  const panRef = useRef<{ pointerId: number; x: number; y: number } | null>(null);

  useEffect(() => {
    let cancelled = false;
    loadPages()
      .then((loaded) => {
        if (!cancelled) setPages(loaded);
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    const onResize = () => setPlace(showWhole);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      try {
        window.localStorage.setItem(PLACE_KEY, JSON.stringify(place));
      } catch {
        // Only a convenience.
      }
    }, 300);
    return () => window.clearTimeout(timer);
  }, [place]);

  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (!body) return;
    const observer = new ResizeObserver(() => setBodyWidth(body.clientWidth));
    observer.observe(body);
    return () => observer.disconnect();
  }, []);

  const pageWidth = Math.max(0, bodyWidth - 16) * zoom;
  const ready = pages.length > 0 && bodyWidth > 0;

  const showPage = (number: number) => {
    const body = bodyRef.current;
    const page = body?.querySelector<HTMLElement>(`[data-reference-page="${number}"]`);
    if (body && page) body.scrollTop = page.offsetTop - 8;
  };

  // Open on the periodic table.
  useLayoutEffect(() => {
    if (!ready) return;
    const body = bodyRef.current;
    const page = body?.querySelector<HTMLElement>(`[data-reference-page="${PERIODIC_TABLE_PAGE}"]`);
    if (body && page) body.scrollTop = page.offsetTop - 8;
  }, [ready]);

  /** Zooms around a point on screen (the middle of the window by default). */
  const zoomTo = useCallback((wanted: number, at?: { x: number; y: number }) => {
    const body = bodyRef.current;
    if (!body) return;
    const next = between(wanted, MIN_ZOOM, MAX_ZOOM);
    if (next === zoomRef.current) return;
    const bounds = body.getBoundingClientRect();
    anchorRef.current = {
      x: at ? at.x - bounds.left : bounds.width / 2,
      y: at ? at.y - bounds.top : bounds.height / 2,
      // Events can arrive faster than redraws: measure from what is on screen.
      ratio: (anchorRef.current?.ratio ?? 1) * (next / zoomRef.current),
    };
    zoomRef.current = next;
    setZoom(next);
  }, []);

  useLayoutEffect(() => {
    const body = bodyRef.current;
    const anchor = anchorRef.current;
    anchorRef.current = null;
    if (!body || !anchor) return;
    body.scrollLeft = (body.scrollLeft + anchor.x) * anchor.ratio - anchor.x;
    body.scrollTop = (body.scrollTop + anchor.y) * anchor.ratio - anchor.y;
  }, [zoom]);

  // Pinch on a trackpad (or Ctrl/⌘ and the wheel) and with two fingers. These
  // must be able to stop the browser zooming the whole page.
  useEffect(() => {
    const body = bodyRef.current;
    if (!body) return;
    let pinch: { distance: number; zoom: number } | null = null;
    const spread = (touches: TouchList) =>
      Math.hypot(touches[0].clientX - touches[1].clientX, touches[0].clientY - touches[1].clientY);
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      zoomTo(zoomRef.current * Math.exp(-between(event.deltaY, -25, 25) * 0.01), { x: event.clientX, y: event.clientY });
    };
    const onTouchStart = (event: TouchEvent) => {
      pinch = event.touches.length === 2 ? { distance: spread(event.touches), zoom: zoomRef.current } : null;
    };
    const onTouchMove = (event: TouchEvent) => {
      if (!pinch || event.touches.length !== 2 || pinch.distance <= 0) return;
      event.preventDefault();
      zoomTo(pinch.zoom * (spread(event.touches) / pinch.distance), {
        x: (event.touches[0].clientX + event.touches[1].clientX) / 2,
        y: (event.touches[0].clientY + event.touches[1].clientY) / 2,
      });
    };
    const onTouchEnd = () => {
      pinch = null;
    };
    body.addEventListener("wheel", onWheel, { passive: false });
    body.addEventListener("touchstart", onTouchStart, { passive: true });
    body.addEventListener("touchmove", onTouchMove, { passive: false });
    body.addEventListener("touchend", onTouchEnd);
    body.addEventListener("touchcancel", onTouchEnd);
    return () => {
      body.removeEventListener("wheel", onWheel);
      body.removeEventListener("touchstart", onTouchStart);
      body.removeEventListener("touchmove", onTouchMove);
      body.removeEventListener("touchend", onTouchEnd);
      body.removeEventListener("touchcancel", onTouchEnd);
    };
  }, [zoomTo]);

  const startGesture = (event: PointerEvent<HTMLElement>) => {
    const edge = event.currentTarget.dataset.edge ?? "move";
    if (event.button !== 0 || gestureRef.current) return;
    if (edge === "move" && (event.target as HTMLElement).closest("button")) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    gestureRef.current = { pointerId: event.pointerId, edge, x: event.clientX, y: event.clientY, start: place };
  };

  const moveGesture = (event: PointerEvent<HTMLElement>) => {
    const gesture = gestureRef.current;
    if (!gesture || gesture.pointerId !== event.pointerId) return;
    const dx = event.clientX - gesture.x;
    const dy = event.clientY - gesture.y;
    const { start, edge } = gesture;
    if (edge === "move") {
      setPlace(fitPlace({ ...start, x: start.x + dx, y: start.y + dy }));
      return;
    }
    const next = { ...start };
    if (edge.includes("e")) next.width = between(start.width + dx, MIN_WIDTH, window.innerWidth - start.x);
    if (edge.includes("s")) next.height = between(start.height + dy, MIN_HEIGHT, window.innerHeight - start.y);
    if (edge.includes("w")) {
      // The right-hand side stays where it is.
      next.width = between(start.width - dx, MIN_WIDTH, start.x + start.width);
      next.x = start.x + start.width - next.width;
    }
    setPlace(next);
  };

  const endGesture = (event: PointerEvent<HTMLElement>) => {
    if (gestureRef.current?.pointerId === event.pointerId) gestureRef.current = null;
  };

  return (
    <section
      className="reference-window"
      id="reference-window"
      role="dialog"
      aria-label="AQA periodic table and data booklet"
      style={{ left: place.x, top: place.y, width: place.width, height: place.height }}
    >
      <header
        className="reference-window__bar"
        data-edge="move"
        onPointerDown={startGesture}
        onPointerMove={moveGesture}
        onPointerUp={endGesture}
        onPointerCancel={endGesture}
      >
        <strong>Data booklet</strong>
        <button type="button" onClick={() => showPage(PERIODIC_TABLE_PAGE)} disabled={!ready}>
          Periodic table
        </button>
        {onAddToBoard ? (
          <button type="button" onClick={onAddToBoard} title="Open the booklet as a document you and the student can write on">
            Write on it
          </button>
        ) : null}
        <span className="reference-window__space" />
        <div className="reference-window__zoom" role="group" aria-label="Booklet zoom">
          <button type="button" aria-label="Zoom booklet out" disabled={zoom <= MIN_ZOOM} onClick={() => zoomTo(zoomRef.current / 1.25)}>
            −
          </button>
          <button type="button" aria-label="Fit booklet to window" title="Fit to window" onClick={() => zoomTo(1)}>
            {Math.round(zoom * 100)}%
          </button>
          <button type="button" aria-label="Zoom booklet in" disabled={zoom >= MAX_ZOOM} onClick={() => zoomTo(zoomRef.current * 1.25)}>
            +
          </button>
        </div>
        <button className="reference-window__close" type="button" aria-label="Close data booklet" onClick={onClose}>
          {closeIcon}
        </button>
      </header>
      <div
        ref={bodyRef}
        className="reference-window__body"
        // A mouse drags the page about; fingers scroll it natively.
        onPointerDown={(event) => {
          const body = event.currentTarget;
          const bounds = body.getBoundingClientRect();
          const onScrollbar = event.clientX - bounds.left > body.clientWidth || event.clientY - bounds.top > body.clientHeight;
          if (event.pointerType !== "mouse" || event.button !== 0 || onScrollbar) return;
          body.setPointerCapture(event.pointerId);
          panRef.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY };
        }}
        onPointerMove={(event) => {
          const pan = panRef.current;
          if (!pan || pan.pointerId !== event.pointerId) return;
          event.currentTarget.scrollLeft -= event.clientX - pan.x;
          event.currentTarget.scrollTop -= event.clientY - pan.y;
          pan.x = event.clientX;
          pan.y = event.clientY;
        }}
        onPointerUp={() => {
          panRef.current = null;
        }}
        onPointerCancel={() => {
          panRef.current = null;
        }}
      >
        {failed ? (
          <p role="alert">The booklet could not be loaded. Close this and try again.</p>
        ) : ready ? (
          pages.map((page, index) => <PageCanvas key={index} page={page} number={index + 1} width={pageWidth} />)
        ) : (
          <p role="status">Opening the booklet…</p>
        )}
      </div>
      {["w", "e", "s", "sw", "se"].map((edge) => (
        <span
          key={edge}
          className={`reference-window__edge reference-window__edge--${edge}`}
          data-edge={edge}
          aria-hidden="true"
          onPointerDown={startGesture}
          onPointerMove={moveGesture}
          onPointerUp={endGesture}
          onPointerCancel={endGesture}
        />
      ))}
    </section>
  );
}
