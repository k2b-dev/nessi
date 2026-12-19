import { onCleanup, onMount } from "solid-js";

export function Mascot(props: { working: boolean }) {
  let drawing!: SVGSVGElement;

  onMount(() => {
    const motion = matchMedia("(prefers-reduced-motion: no-preference)");
    function rest() {
      drawing.removeAttribute("style");
    }
    function follow(event: PointerEvent) {
      if (!motion.matches || event.pointerType !== "mouse") return;
      const box = drawing.getBoundingClientRect();
      const pixel = box.width / 32;
      // Track each axis separately so looking sideways still leaves room to look up.
      const offset = (delta: number) => Math.max(-2, Math.min(2, Math.round(delta / (4 * pixel)))) + "px";
      drawing.style.setProperty("--look-x", offset(event.clientX - (box.left + 14.5 * pixel)));
      drawing.style.setProperty("--look-y", offset(event.clientY - (box.bottom - 16 * pixel)));
    }
    window.addEventListener("pointermove", follow);
    document.documentElement.addEventListener("pointerleave", rest);
    motion.addEventListener("change", rest);
    onCleanup(() => {
      window.removeEventListener("pointermove", follow);
      document.documentElement.removeEventListener("pointerleave", rest);
      motion.removeEventListener("change", rest);
    });
  });

  return (
    <div class="mascot" classList={{ working: props.working }} aria-hidden="true">
      <svg ref={drawing} viewBox="0 -11 32 36" shape-rendering="crispEdges" fill="#192e50">
        <g>
          {/* Neck, dorsal fins and pale underside */}
          <path d="M12 16h10v-1h4v3h-1v1h-1v1h4v3h-1v1h-2v1h3v3h-2v1h-2v2h-1v2H9v-3h2v-2h2v-2h1v-5h-2Z" />
          <path fill="#3958a8" d="M21 16h4v1h-1v1h-3ZM23 21h4v1h-1v1h-3ZM23 26h4v1h-2v1h-2Z" />
          <path fill="#6db0bd" d="M13 16h9v3h1v2h1v6h-1v2h-1v2h-1v2H10v-2h2v-2h2v-2h1v-7h-2Z" />
          <path fill="#7ccac3" d="M15 19h5v2h2v5h-1v2h-1v2h-2v3h-6v-3h2v-2h1Z" />
          <path fill="#fdf1cf" d="M15 20h3v2h1v4h-1v2h-1v2h-2v2h-1v1h-4v-2h2v-2h2v-2h1Z" />
          <path fill="#3958a8" d="M21 22h1v1h-1ZM20 25h1v1h-1ZM22 24h1v1h-1Z" />
          {/* Head, ears and snout */}
          <path d="M1 12h1v-1h2v-1h1V6h1V4h2V3h3V2h7V1h3v2h1v1h2v2h1V5h4v3h-1v2h-2v1h-2v3h-1v2h-2v1h-3v1h-2v1H5v-1H3v-1H2v-1H1Z" />
          <path fill="#6db0bd" d="M6 6h1V5h2V4h3V3h6V2h2v1h-1v1h2v1h2v3h2V7h1V6h2v2h-1v1h-2v1h-2v4h-1v1h-2v1h-3v1H6Z" />
          <path fill="#7ccac3" d="M6 6h1V5h2V4h3V3h5v1h3v1h1v1h1v7h-3v2h-3v2H6Z" />
          <path fill="#b9ebe1" d="M9 5h1V4h3V3h4v1h-4v1h-3v1H9ZM23 8h2V7h2v1h-2v1h-2Z" />
          <path fill="#7ccac3" d="M2 12h2v-1h3v-1h5v2h3v4h-2v2H5v-1H3v-1H2Z" />
          <path fill="#b9ebe1" d="M2 12h2v-1h4v1H4v1H2Z" />
          <path fill="#fdf1cf" d="M3 15h2v1h7v-1h2v-1h3v2h-2v1h-1v1H5v-1H3Z" />
          <path d="M3 13h1v1H3ZM6 13h1v1H6ZM4 15h2v1h5v-1h2v-1h1v2h-2v1H5v-1H4Z" />
          <path fill="#f5ac99" d="M17 14h3v1h-3Z" />
          {/* Closed lids show through for a few frames at a time. */}
          <path d="M8 9h1v1h3V9h1v2H8ZM16 9h1v1h3V9h1v2h-5Z" />
          <g class="open-eyes">
            <path fill="#fff" d="M7 6h1V5h5v1h1v6h-1v1H8v-1H7ZM15 6h1V5h5v1h1v6h-1v1h-5v-1h-1Z" />
            <g class="eyes" fill="#0b192e">
              <path d="M9 7h3v3h-1v1h-1v-1H9ZM17 7h3v3h-1v1h-1v-1h-1Z" />
              <path fill="#b9ebe1" d="M9 7h1v1H9ZM17 7h1v1h-1Z" />
            </g>
          </g>
        </g>
        <g class="thought" transform="translate(0 -10)">
          <path fill="#3958a8" d="M16 3h1V2h2V1h9v1h2v1h1v5h-1v1h-2v1h-9V9h-2V8h-1ZM25 11h2v2h-2ZM23 14h1v1h-1Z" />
          <path fill="#f1fbff" d="M17 4h1V3h2V2h7v1h2v1h1v3h-1v1h-2v1h-7V8h-2V7h-1Z" />
          <g fill="#3958a8">
            <rect x="19" y="5" width="2" height="2" />
            <rect x="23" y="5" width="2" height="2" />
            <rect x="27" y="5" width="2" height="2" />
          </g>
        </g>
      </svg>
    </div>
  );
}
