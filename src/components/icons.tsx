import type { ReactNode, SVGProps } from "react";

type IconProps = SVGProps<SVGSVGElement> & { size?: number };

function Stroke({ size = 20, children, ...rest }: IconProps & { children: ReactNode }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.9}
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

function Fill({ size = 20, children, ...rest }: IconProps & { children: ReactNode }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
      focusable="false"
      {...rest}
    >
      {children}
    </svg>
  );
}

export const PlayIcon = (p: IconProps) => (
  <Fill {...p}>
    <path d="M7.5 5.06c0-.9.98-1.45 1.75-1L20.1 11a1.17 1.17 0 0 1 0 2L9.25 19.94c-.77.45-1.75-.1-1.75-1V5.06Z" />
  </Fill>
);

export const PauseIcon = (p: IconProps) => (
  <Fill {...p}>
    <rect x="6" y="4.5" width="4.2" height="15" rx="1.4" />
    <rect x="13.8" y="4.5" width="4.2" height="15" rx="1.4" />
  </Fill>
);

export const BackIcon = (p: IconProps) => (
  <Stroke {...p}>
    <path d="M19 12H5" />
    <path d="m12 19-7-7 7-7" />
  </Stroke>
);

export const ChevronLeftIcon = (p: IconProps) => (
  <Stroke {...p}>
    <path d="m15 18-6-6 6-6" />
  </Stroke>
);

export const CloseIcon = (p: IconProps) => (
  <Stroke {...p}>
    <path d="M18 6 6 18M6 6l12 12" />
  </Stroke>
);

export const SearchIcon = (p: IconProps) => (
  <Stroke {...p}>
    <circle cx="11" cy="11" r="7.5" />
    <path d="m21 21-4.3-4.3" />
  </Stroke>
);

export const InfoIcon = (p: IconProps) => (
  <Stroke {...p}>
    <circle cx="12" cy="12" r="9.5" />
    <path d="M12 16v-4.5M12 8h.01" />
  </Stroke>
);

export const RefreshIcon = (p: IconProps) => (
  <Stroke {...p}>
    <path d="M21 12a9 9 0 1 1-2.64-6.36" />
    <path d="M21 4v5h-5" />
  </Stroke>
);

export const StarIcon = (p: IconProps) => (
  <Fill {...p}>
    <path d="M12 2.6l2.9 5.88 6.5.95-4.7 4.58 1.11 6.47L12 17.42 6.19 20.48 7.3 14.01 2.6 9.43l6.5-.95L12 2.6Z" />
  </Fill>
);

export const CheckIcon = (p: IconProps) => (
  <Stroke {...p}>
    <path d="M20 6 9 17l-5-5" />
  </Stroke>
);

export const WarningIcon = (p: IconProps) => (
  <Stroke {...p}>
    <path d="M10.3 3.9 2.4 17.3A2 2 0 0 0 4.1 20.3h15.8a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z" />
    <path d="M12 9v4.5M12 17h.01" />
  </Stroke>
);

export const SubtitlesIcon = (p: IconProps) => (
  <svg
    width={p.size ?? 20}
    height={p.size ?? 20}
    viewBox="0 0 24 24"
    fill="none"
    aria-hidden="true"
    focusable="false"
    {...p}
  >
    <rect x="2.5" y="4.5" width="19" height="15" rx="3.5" stroke="currentColor" strokeWidth="1.9" />
    <path
      d="M9.6 10.1a2.4 2.4 0 1 0 0 3.8M17.2 10.1a2.4 2.4 0 1 0 0 3.8"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
    />
  </svg>
);

export const AudioIcon = (p: IconProps) => (
  <Stroke {...p}>
    <path d="M4 10v4M8 7v10M12 4.5v15M16 8v8M20 10v4" />
  </Stroke>
);

export const VolumeIcon = (p: IconProps) => (
  <Stroke {...p}>
    <path d="M11 5 6.5 8.8H3.5v6.4h3L11 19V5Z" />
    <path d="M15.2 8.8a4.5 4.5 0 0 1 0 6.4M18.2 6a8.5 8.5 0 0 1 0 12" />
  </Stroke>
);

export const VolumeMuteIcon = (p: IconProps) => (
  <Stroke {...p}>
    <path d="M11 5 6.5 8.8H3.5v6.4h3L11 19V5Z" />
    <path d="m15.5 9.5 5 5M20.5 9.5l-5 5" />
  </Stroke>
);

export const SeekBackIcon = (p: IconProps) => (
  <Stroke {...p}>
    <path d="M3.5 4.5v5.5H9" />
    <path d="M4.3 14.2a8.3 8.3 0 1 0 1.9-7.2L3.5 10" />
  </Stroke>
);

export const SeekForwardIcon = (p: IconProps) => (
  <Stroke {...p}>
    <path d="M20.5 4.5v5.5H15" />
    <path d="M19.7 14.2a8.3 8.3 0 1 1-1.9-7.2L20.5 10" />
  </Stroke>
);

export const FullscreenIcon = (p: IconProps) => (
  <Stroke {...p}>
    <path d="M8 3.5H5.5a2 2 0 0 0-2 2V8M20.5 8V5.5a2 2 0 0 0-2-2H16M16 20.5h2.5a2 2 0 0 0 2-2V16M3.5 16v2.5a2 2 0 0 0 2 2H8" />
  </Stroke>
);

export const FullscreenExitIcon = (p: IconProps) => (
  <Stroke {...p}>
    <path d="M8 3.5V6a2 2 0 0 1-2 2H3.5M20.5 8H18a2 2 0 0 1-2-2V3.5M16 20.5V18a2 2 0 0 1 2-2h2.5M3.5 16H6a2 2 0 0 1 2 2v2.5" />
  </Stroke>
);

export const ExternalIcon = (p: IconProps) => (
  <Stroke {...p}>
    <path d="M14 4h6v6M20 4l-9 9" />
    <path d="M18 13.5V18a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4.5" />
  </Stroke>
);

export const ClapperIcon = (p: IconProps) => (
  <Stroke {...p}>
    <path d="M3.5 9.5h17v9a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2v-9Z" />
    <path d="m3.8 9.3 1.4-4.2 15.3 2.8-.6 1.9M8.6 5.2l2.6 4M13.6 6.1l2.6 4" />
  </Stroke>
);

export const CompassIcon = (p: IconProps) => (
  <Stroke {...p}>
    <circle cx="12" cy="12" r="9.5" />
    <path d="m15.8 8.2-2 5.6-5.6 2 2-5.6 5.6-2Z" />
  </Stroke>
);

export const SettingsIcon = (p: IconProps) => (
  <Stroke {...p}>
    <circle cx="12" cy="12" r="3.2" />
    <path d="M19.4 15a1.7 1.7 0 0 0 .34 1.87l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.7 1.7 0 0 0-1.87-.34 1.7 1.7 0 0 0-1 1.55V21a2 2 0 1 1-4 0v-.09a1.7 1.7 0 0 0-1.1-1.55 1.7 1.7 0 0 0-1.87.34l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.7 1.7 0 0 0 .34-1.87 1.7 1.7 0 0 0-1.55-1H3a2 2 0 1 1 0-4h.09a1.7 1.7 0 0 0 1.55-1.1 1.7 1.7 0 0 0-.34-1.87l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.7 1.7 0 0 0 1.87.34h.01a1.7 1.7 0 0 0 1-1.55V3a2 2 0 1 1 4 0v.09a1.7 1.7 0 0 0 1 1.55 1.7 1.7 0 0 0 1.87-.34l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.7 1.7 0 0 0-.34 1.87v.01a1.7 1.7 0 0 0 1.55 1H21a2 2 0 1 1 0 4h-.09a1.7 1.7 0 0 0-1.55 1Z" />
  </Stroke>
);

export const HistoryIcon = (p: IconProps) => (
  <Stroke {...p}>
    <path d="M3.5 12a8.5 8.5 0 1 0 2.5-6" />
    <path d="M3.5 4.5V9H8" />
    <path d="M12 8v4.3l2.8 1.7" />
  </Stroke>
);

export const PopcornIcon = (p: IconProps) => (
  <Stroke {...p}>
    <path d="M5 9.5h14l-1.2 10.2a1.5 1.5 0 0 1-1.5 1.3H7.7a1.5 1.5 0 0 1-1.5-1.3L5 9.5Z" />
    <path d="M6.5 9.5a2.6 2.6 0 0 1 1.4-4.6 2.9 2.9 0 0 1 5.2-1.3 2.8 2.8 0 0 1 4.7 1.6 2.6 2.6 0 0 1 .7 4.3" />
  </Stroke>
);
