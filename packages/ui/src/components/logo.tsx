import { For, type ComponentProps } from "solid-js"
import { LETTERS } from "../typography/wordmark/letters"

// LarpCode wordmark glyph set.
//
// Eight letters - L A R P C O D E - on the shared 234x42 viewBox with the
// animated wordmark. Glyph geometry lives in `typography/wordmark/letters.ts`
// so the static Logo, splash, lodger animation, and pin board all share one
// source of truth. The weak paths render under the stems with
// --icon-weak-base so counters cast a shadow the same way the old OPENCODE
// wordmark did.
//
// The lodger lives in the top counter of the `O` (index 5, centre 162, 15).

export const Mark = (props: { class?: string }) => {
  return (
    <svg
      data-component="logo-mark"
      classList={{ [props.class ?? ""]: !!props.class }}
      viewBox="0 0 16 20"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
    >
      <path data-slot="logo-mark-l" d="M0 0H6V14H0ZM0 14H16V20H0Z" fill="var(--icon-strong-base)" />
    </svg>
  )
}

export const Splash = (props: Pick<ComponentProps<"svg">, "ref" | "class">) => {
  return (
    <svg
      ref={props.ref}
      data-component="logo-splash"
      classList={{ [props.class ?? ""]: !!props.class }}
      viewBox="0 0 80 100"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
    >
      <path data-slot="logo-splash-l" d="M0 0H24V76H0ZM0 76H80V100H0Z" fill="var(--icon-strong-base)" />
    </svg>
  )
}

export const Logo = (props: { class?: string }) => {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 234 42"
      fill="none"
      classList={{ [props.class ?? ""]: !!props.class }}
    >
      <For each={LETTERS}>
        {(letter) => (
          <g data-letter={letter.letter}>
            <path d={letter.weak} fill="var(--icon-weak-base)" />
            <path d={letter.stem} fill={letter.fill} />
          </g>
        )}
      </For>
    </svg>
  )
}
