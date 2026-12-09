/**
 * Inline 16px stroke icons. No emoji and no icon font: these inherit `currentColor`, scale with
 * the text, and ship inside the bundle so the CSP never needs an external source.
 */
import type { SVGAttributes } from 'preact';

type IconProps = SVGAttributes<SVGSVGElement> & { size?: number };

function Svg({ size = 16, children, ...rest }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      {...rest}
    >
      {children}
    </svg>
  );
}

export const IconFolder = (p: IconProps) => (
  <Svg {...p}>
    <path d="M1.75 4.25A1 1 0 0 1 2.75 3.25h3.1l1.3 1.6h5.1a1 1 0 0 1 1 1v6.15a1 1 0 0 1-1 1h-9.5a1 1 0 0 1-1-1z" />
  </Svg>
);

export const IconFile = (p: IconProps) => (
  <Svg {...p}>
    <path d="M9.25 1.75H4.25a1 1 0 0 0-1 1v10.5a1 1 0 0 0 1 1h7.5a1 1 0 0 0 1-1V5.25z" />
    <path d="M9.25 1.75v3.5h3.5" />
  </Svg>
);

export const IconHome = (p: IconProps) => (
  <Svg {...p}>
    <path d="M2.25 7 8 2.25 13.75 7" />
    <path d="M3.75 6.4v6.35a.5.5 0 0 0 .5.5h7.5a.5.5 0 0 0 .5-.5V6.4" />
  </Svg>
);

export const IconUsers = (p: IconProps) => (
  <Svg {...p}>
    <circle cx="6" cy="5.25" r="2.25" />
    <path d="M1.75 13.25c0-2.2 1.9-3.75 4.25-3.75s4.25 1.55 4.25 3.75" />
    <path d="M10.75 3.3a2.25 2.25 0 0 1 0 4.4M11.5 9.8c1.6.45 2.75 1.7 2.75 3.45" />
  </Svg>
);

export const IconSearch = (p: IconProps) => (
  <Svg {...p}>
    <circle cx="7" cy="7" r="4.25" />
    <path d="M10.2 10.2l3.05 3.05" />
  </Svg>
);

export const IconUpload = (p: IconProps) => (
  <Svg {...p}>
    <path d="M8 10.75V2.5" />
    <path d="M5 5.5 8 2.5l3 3" />
    <path d="M2.75 10v2.25a1 1 0 0 0 1 1h8.5a1 1 0 0 0 1-1V10" />
  </Svg>
);

export const IconFolderPlus = (p: IconProps) => (
  <Svg {...p}>
    <path d="M1.75 4.25a1 1 0 0 1 1-1h3.1l1.3 1.6h5.1a1 1 0 0 1 1 1v6.15a1 1 0 0 1-1 1h-9.5a1 1 0 0 1-1-1z" />
    <path d="M8 7.4v3.4M6.3 9.1h3.4" />
  </Svg>
);

export const IconLink = (p: IconProps) => (
  <Svg {...p}>
    <path d="M6.4 9.6a2.4 2.4 0 0 1 0-3.4l1.9-1.9a2.4 2.4 0 0 1 3.4 3.4l-.9.9" />
    <path d="M9.6 6.4a2.4 2.4 0 0 1 0 3.4l-1.9 1.9a2.4 2.4 0 0 1-3.4-3.4l.9-.9" />
  </Svg>
);

export const IconPencil = (p: IconProps) => (
  <Svg {...p}>
    <path d="M11.1 2.6a1.2 1.2 0 0 1 1.7 1.7L5.4 11.7l-2.6.8.8-2.6z" />
  </Svg>
);

export const IconMove = (p: IconProps) => (
  <Svg {...p}>
    <path d="M8 2.75v10.5M2.75 8h10.5" />
    <path d="M6 4.75 8 2.75l2 2M6 11.25l2 2 2-2M4.75 6l-2 2 2 2M11.25 6l2 2-2 2" />
  </Svg>
);

export const IconTrash = (p: IconProps) => (
  <Svg {...p}>
    <path d="M2.75 4.5h10.5" />
    <path d="M6.25 4.5V3.1a.6.6 0 0 1 .6-.6h2.3a.6.6 0 0 1 .6.6v1.4" />
    <path d="M4.1 4.5l.6 8.1a.9.9 0 0 0 .9.9h4.8a.9.9 0 0 0 .9-.9l.6-8.1" />
  </Svg>
);

export const IconDownload = (p: IconProps) => (
  <Svg {...p}>
    <path d="M8 2.5v8.25" />
    <path d="M5 7.75 8 10.75l3-3" />
    <path d="M2.75 12.75h10.5" />
  </Svg>
);

export const IconClose = (p: IconProps) => (
  <Svg {...p}>
    <path d="M4 4l8 8M12 4l-8 8" />
  </Svg>
);

export const IconCheck = (p: IconProps) => (
  <Svg {...p}>
    <path d="M3 8.5 6.25 11.75 13 5" />
  </Svg>
);

export const IconCopy = (p: IconProps) => (
  <Svg {...p}>
    <rect x="5.25" y="5.25" width="8" height="8" rx="1" />
    <path d="M10.75 5.25v-1.5a1 1 0 0 0-1-1h-6a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h1.5" />
  </Svg>
);

export const IconPause = (p: IconProps) => (
  <Svg {...p}>
    <path d="M6 3.25v9.5M10 3.25v9.5" />
  </Svg>
);

export const IconPlay = (p: IconProps) => (
  <Svg {...p}>
    <path d="M5 3.4 12 8l-7 4.6z" />
  </Svg>
);

export const IconDots = (p: IconProps) => (
  <Svg {...p} strokeWidth={0} fill="currentColor">
    <circle cx="8" cy="3.4" r="1.3" />
    <circle cx="8" cy="8" r="1.3" />
    <circle cx="8" cy="12.6" r="1.3" />
  </Svg>
);

export const IconMenu = (p: IconProps) => (
  <Svg {...p}>
    <path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h11" />
  </Svg>
);

export const IconArrowUp = (p: IconProps) => (
  <Svg {...p} size={p.size ?? 12}>
    <path d="M8 12.5V3.5M4.5 7 8 3.5 11.5 7" />
  </Svg>
);

export const IconArrowDown = (p: IconProps) => (
  <Svg {...p} size={p.size ?? 12}>
    <path d="M8 3.5v9M4.5 9 8 12.5 11.5 9" />
  </Svg>
);

export const IconChevronRight = (p: IconProps) => (
  <Svg {...p} size={p.size ?? 14}>
    <path d="M6 3.5 10.5 8 6 12.5" />
  </Svg>
);

export const IconAlert = (p: IconProps) => (
  <Svg {...p}>
    <path d="M8 2.75 14.25 13.25H1.75z" />
    <path d="M8 6.5v3.2M8 11.4v.6" />
  </Svg>
);

export const IconShield = (p: IconProps) => (
  <Svg {...p}>
    <path d="M8 1.75 13.25 3.5v4.2c0 3.1-2.2 5.2-5.25 6.55C4.95 12.9 2.75 10.8 2.75 7.7V3.5z" />
  </Svg>
);

/** The fast local path. A lightning bolt reads as "speed" without needing a label. */
export const IconBolt = (p: IconProps) => (
  <Svg {...p}>
    <path d="M9 1.75 3.75 9.25H7.5l-.5 5 5.25-7.5H8.5z" />
  </Svg>
);
