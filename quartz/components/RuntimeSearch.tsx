import type { QuartzComponent } from "./types"
// @ts-ignore Quartz compiles inline modules into an isolated browser script.
import script from "./scripts/runtime-search.inline"

export default function RuntimeSearch(component: QuartzComponent) {
  // Retain the upstream accessible widget and CSS; the live index also needs
  // updates and removals, rather than an append-only search index.
  // Configure the cached layout instance. The emitter also visits the registry,
  // so calling Search() again would emit two implementations on the same input.
  component.afterDOMLoaded = script
  return component
}
