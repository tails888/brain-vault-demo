import type { SVGProps } from 'react';

/** Simple line icons, drawn on a 24x24 grid. */

const PATHS: Record<string, string[]> = {
  home: ['M3 10.5 12 3l9 7.5', 'M5 9.5V20h14V9.5', 'M10 20v-6h4v6'],
  notes: ['M6 3h9l4 4v14H6z', 'M14 3v5h5', 'M9 12h6', 'M9 16h6'],
  today: ['M4 6h16v15H4z', 'M4 10h16', 'M8 3v5', 'M16 3v5'],
  tasks: ['M4 5h3v3H4z', 'M4 13h3v3H4z', 'M11 6.5h9', 'M11 14.5h9', 'M4 20h16'],
  check: ['M5 12.5l4.5 4.5L19 7.5'],
  graph: ['M6 7a2 2 0 1 0 0-.01', 'M18 6a2 2 0 1 0 0-.01', 'M17 18a2 2 0 1 0 0-.01', 'M7.8 7.6 15.2 16.6', 'M8 6.8h8', 'M17.6 8v8'],
  settings: ['M4 7h10', 'M18 7h2', 'M4 17h2', 'M10 17h10', 'M16 7a2 2 0 1 0 0-.01', 'M8 17a2 2 0 1 0 0-.01'],
  search: ['M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14z', 'M16.2 16.2 21 21'],
  plus: ['M12 5v14', 'M5 12h14'],
  down: ['M6.5 9.5 12 15l5.5-5.5'],
  wave: ['M4 10v4', 'M8 7v10', 'M12 4v16', 'M16 8v8', 'M20 11v2'],
  camera: ['M4 8h3l2-3h6l2 3h3v11H4z', 'M12 10a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7z'],
  mic: ['M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3z', 'M5.5 11.5a6.5 6.5 0 0 0 13 0', 'M12 18v3', 'M8.5 21h7'],
  video: ['M3 7h12v10H3z', 'M15 10.5 21 7v10l-6-3.5'],
  file: ['M20 11.5 12.2 19.3a5 5 0 0 1-7-7L13 4.4a3.3 3.3 0 0 1 4.7 4.7l-7.8 7.8a1.7 1.7 0 0 1-2.4-2.4L14.6 7.4'],
  back: ['M15 5l-7 7 7 7'],
  forward: ['M9 5l7 7-7 7'],
  more: ['M5 12h.01', 'M12 12h.01', 'M19 12h.01'],
  trash: ['M4 7h16', 'M9 7V4h6v3', 'M6 7l1 13h10l1-13', 'M10 11v6', 'M14 11v6'],
  folder: ['M3 6h7l2 2.5h9V19H3z'],
  tag: ['M3 4h8l10 10-7 7L4 11z', 'M7.5 8.5h.01'],
  link: ['M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1', 'M14 10a4 4 0 0 0-5.7 0l-3 3A4 4 0 0 0 11 18.700l1-1'],
  bold: ['M7 4h6a4 4 0 0 1 0 8H7z', 'M7 12h7a4 4 0 0 1 0 8H7z'],
  italic: ['M10 4h8', 'M6 20h8', 'M14 4l-4 16'],
  heading: ['M6 4v16', 'M18 4v16', 'M6 12h12'],
  list: ['M9 6h11', 'M9 12h11', 'M9 18h11', 'M4.5 6h.01', 'M4.5 12h.01', 'M4.5 18h.01'],
  checklist: ['M3.5 6l1.5 1.5L8 4.5', 'M3.5 16l1.5 1.5L8 14.500', 'M11.500 6h9', 'M11.500 16h9'],
  quote: ['M5 6v12', 'M10 8h10', 'M10 12h10', 'M10 16h6'],
  x: ['M6 6l12 12', 'M18 6 6 18'],
  download: ['M12 4v11', 'M7 11l5 5 5-5', 'M4 20h16'],
  stop: ['M7 7h10v10H7z'],
  offline: ['M3 3l18 18', 'M7 18h10a4 4 0 0 0 2.6-7', 'M16.500 9.200A6 6 0 0 0 6 10a4 4 0 0 0 .5 7.900'],
  undo: ['M9 6 4 11l5 5', 'M4 11h11a5 5 0 0 1 0 10h-3'],
  logout: ['M10 4H5v16h5', 'M14 8l4 4-4 4', 'M18 12H9'],
  share: ['M12 15V4', 'M8 8l4-4 4 4', 'M5 12v8h14v-8'],
  bookmark: ['M6 3h12v18l-6-4.500L6 21z'],
  bell: ['M6 16.500V11a6 6 0 0 1 12 0v5.500l1.500 2h-15z', 'M10 21.500h4'],
  clock: ['M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z', 'M12 7.500V12l3 2'],
  spark: ['M11 4l1.700 4.800 4.800 1.700-4.800 1.700L11 17l-1.700-4.800L4.500 10.500l4.800-1.700z', 'M18.500 15.500v4', 'M16.500 17.500h4'],
  pin: ['M9 3.500h6l-.800 5.500 3.300 3.500v1.500h-11v-1.500l3.300-3.500z', 'M12 14v7'],
  copy: ['M9 9h11v11H9z', 'M5.500 15H4V4h11v1.500'],
  up: ['M12 19V5', 'M6 11l6-6 6 6'],
  media: ['M4 5h16v14H4z', 'M4 16l4.5-4.5 4 4 2.5-2.5L20 18', 'M15.5 9.5h.01'],
  globe: ['M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z', 'M3 12h18', 'M12 3c2.500 2.600 3.800 5.600 3.800 9s-1.300 6.400-3.800 9c-2.500-2.600-3.800-5.600-3.800-9S9.500 5.600 12 3z'],
};

export type IconName = keyof typeof PATHS;

export function Icon({ name, size = 22, ...rest }: { name: IconName; size?: number } & SVGProps<SVGSVGElement>) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      {...rest}
    >
      {PATHS[name].map((d, i) => (
        <path key={i} d={d} />
      ))}
    </svg>
  );
}
