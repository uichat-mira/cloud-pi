type IconProps = {
  className?: string;
};

const base = {
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.9,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
  "aria-hidden": true,
};

export function IconChat({ className }: IconProps) {
  return (
    <svg {...base} className={className}>
      <path d="M4 5.5h16a1.5 1.5 0 0 1 1.5 1.5v9a1.5 1.5 0 0 1-1.5 1.5H9l-4.5 3.5v-3.5H4A1.5 1.5 0 0 1 2.5 16V7A1.5 1.5 0 0 1 4 5.5Z" />
      <path d="M8 10h8M8 13.5h5" />
    </svg>
  );
}

export function IconMemory({ className }: IconProps) {
  return (
    <svg {...base} className={className}>
      <path d="M7 4h10a2 2 0 0 1 2 2v14H8a2 2 0 0 1-2-2V4Z" />
      <path d="M6 16h13M10 8h5M10 11.5h3.5" />
    </svg>
  );
}

export function IconTasks({ className }: IconProps) {
  return (
    <svg {...base} className={className}>
      <rect x="3.5" y="5" width="17" height="15.5" rx="3" />
      <path d="M8 3v4M16 3v4M3.5 10h17M9 14.5h6" />
    </svg>
  );
}

export function IconMe({ className }: IconProps) {
  return (
    <svg {...base} className={className}>
      <circle cx="12" cy="8" r="3.8" />
      <path d="M4.5 20.5c1.2-3.8 3.9-5.8 7.5-5.8s6.3 2 7.5 5.8" />
    </svg>
  );
}

export function IconRefresh({ className }: IconProps) {
  return (
    <svg {...base} className={className}>
      <path d="M19.5 11a7.8 7.8 0 0 0-14.4-3M4.5 4.5V8H8" />
      <path d="M4.5 13a7.8 7.8 0 0 0 14.4 3M19.5 19.5V16H16" />
    </svg>
  );
}

export function IconArrowUp({ className }: IconProps) {
  return (
    <svg {...base} className={className}>
      <path d="M12 19V5M6 11l6-6 6 6" />
    </svg>
  );
}

export function IconArrowLeft({ className }: IconProps) {
  return (
    <svg {...base} className={className}>
      <path d="M19 12H5M11 6l-6 6 6 6" />
    </svg>
  );
}

export function IconChevronRight({ className }: IconProps) {
  return (
    <svg {...base} className={className}>
      <path d="M9 6l6 6-6 6" />
    </svg>
  );
}

export function IconDownload({ className }: IconProps) {
  return (
    <svg {...base} className={className}>
      <path d="M12 3.5v11M7.5 10.5 12 15l4.5-4.5M5 20h14" />
    </svg>
  );
}

export function IconLink({ className }: IconProps) {
  return (
    <svg {...base} className={className}>
      <path d="M10.5 13.5a4.6 4.6 0 0 0 6.5.4l2-2a4.6 4.6 0 0 0-6.5-6.5l-1.1 1.1" />
      <path d="M13.5 10.5a4.6 4.6 0 0 0-6.5-.4l-2 2a4.6 4.6 0 0 0 6.5 6.5l1.1-1.1" />
    </svg>
  );
}

export function IconSparkles({ className }: IconProps) {
  return (
    <svg {...base} className={className}>
      <path d="M12 3.5 13.8 9l5.5 1.8-5.5 1.8L12 18l-1.8-5.4L4.7 10.8 10.2 9 12 3.5Z" />
      <path d="M19 16.5 19.7 18.4 21.5 19l-1.8.6L19 21.5l-.6-1.9-1.8-.6 1.8-.6.6-1.9Z" />
    </svg>
  );
}

export function IconLogout({ className }: IconProps) {
  return (
    <svg {...base} className={className}>
      <path d="M10 5H6.5A2.5 2.5 0 0 0 4 7.5v9A2.5 2.5 0 0 0 6.5 19H10" />
      <path d="M15 16l4-4-4-4M19 12H9" />
    </svg>
  );
}
