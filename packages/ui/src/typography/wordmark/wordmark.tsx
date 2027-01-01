import { createUniqueId, For, type ComponentProps } from "solid-js"
import { LETTERS } from "./letters"

// LarpCode splash + hero wordmark.
//
// Eight letters - L A R P C O D E - on the shared 234x42 viewBox with the
// small Logo (./packages/ui/src/components/logo.tsx). Downstream the splash
// renders this with `w-4/5` + `h-auto`, so the aspect ratio of the viewBox is
// all that matters - the browser scales it to whatever pixel size the layout
// allocates.
//
// Glyph geometry lives in `letters.ts`: 24px letters on a 3px pixel grid at
// x = 0, 30, 60, 90, 120, 150, 180, 210 (centres 12, 42, 72, 102, 132, 162,
// 192, 222). LARP use --icon-base, CODE uses --icon-strong-base.
export function Wordmark(
  props: Pick<ComponentProps<"svg">, "class"> & { fade?: boolean; muted?: boolean; outline?: boolean },
) {
  const mask = createUniqueId()
  const maskGradient = createUniqueId()
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 234 42"
      fill="none"
      classList={{
        [props.class ?? ""]: !!props.class,
        "overflow-visible [&_path]:[vector-effect:non-scaling-stroke]": props.outline,
      }}
    >
      <g opacity={props.muted === false ? 1 : 0.6} class="[[data-color-scheme=dark]_&]:opacity-100">
        <g mask={props.fade === false ? undefined : `url(#${mask})`}>
          <g
            opacity={props.muted === false ? 1 : 0.16 * 0.7}
            fill={props.outline ? "none" : "currentColor"}
            stroke={props.outline ? "currentColor" : undefined}
            stroke-width={props.outline ? 1 : undefined}
          >
            <For each={LETTERS}>
              {(letter) => (
                <path
                  data-letter={letter.letter}
                  pathLength={props.outline ? 1 : undefined}
                  d={letter.stem}
                />
              )}
            </For>
          </g>
        </g>
      </g>
      <defs>
        <mask id={mask} style="mask-type:alpha" maskUnits="userSpaceOnUse" x="0" y="0" width="234" height="42">
          <rect width="234" height="42" fill={`url(#${maskGradient})`} />
        </mask>
        <linearGradient id={maskGradient} x1="117" y1="22" x2="117" y2="42" gradientUnits="userSpaceOnUse">
          <stop stop-color="white" stop-opacity="0.7" />
          <stop offset="1" stop-color="white" stop-opacity="0" />
        </linearGradient>
      </defs>
    </svg>
  )
}
