import { clsx, type ClassValue } from "clsx"
import { extendTailwindMerge } from "tailwind-merge"

/**
 * Our type scale uses `text-caption`, `text-small`, `text-title`, etc. By
 * default tailwind-merge cannot tell those from text-colour utilities, so it
 * would drop a neighbouring `text-on-accent` when both appeared on a button.
 * Register the custom font-size utilities explicitly; this keeps colour and
 * size independent in every variant.
 */
const twMerge = extendTailwindMerge({
  extend: {
    classGroups: {
      "font-size": [
        {
          text: [
            "caption",
            "small",
            "body",
            "headline",
            "title",
            "large-title",
            "number",
          ],
        },
      ],
    },
  },
})

/** Merge conditional class names, letting later Tailwind utilities win. */
export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}
