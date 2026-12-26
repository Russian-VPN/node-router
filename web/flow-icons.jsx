const shapes = {
  dns: 'M12 3a3 3 0 1 0 .01 0 M5 15a3 3 0 1 0 .01 0 M19 15a3 3 0 1 0 .01 0 M12 9v3H5v3m14 0v-3h-7',
  server: 'M3 3h18v7H3z M3 14h18v7H3z M6 6h2 M6 17h2 M16 6h2 M16 17h2',
  web: 'M2 4h20v16H2z M2 9h20 M5 6.5h1 M9 6.5h1 M9 12l-3 3 3 3 M15 12l3 3-3 3',
  panel: 'M3 3h7v18H3z M14 3h7v7h-7z M14 14h7v7h-7z',
  gateway: 'M3 4h18v13H3z M12 17v4 M7 21h10',
  internet: 'M3 12a9 9 0 1 0 18 0 9 9 0 1 0-18 0 M3 12h18 M12 3q-7 9 0 18 7-9 0-18',
  entry: 'M13 4h6a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1h-6 M4 12h12m-5-5 5 5-5 5',
  transit: 'M3 4h18v6H3z M3 14h18v6H3z M6 7h2 M6 17h2',
  haproxy: 'M12 4v16 M5 20h14 M4 7h16 M5 7l-3 7q3 3 6 0z M19 7l-3 7q3 3 6 0z',
  external: 'M2 12h20 M6 8l-4 4 4 4 M18 8l4 4-4 4 M10 5h4m-4 14h4',
  warp: 'M7 18a5 5 0 1 1 1-10 6 6 0 0 1 11 3 3.6 3.6 0 0 1-1 7z',
  proxy: 'M8 7h12l-4-4m4 4-4 4 M16 17H4l4 4m-4-4 4-4',
  cdn: 'M3 7l9-4 9 4-9 4z M3 12l9 4 9-4 M3 17l9 4 9-4',
  block: 'M3 12a9 9 0 1 0 18 0 9 9 0 1 0-18 0 M6 6l12 12',
  openflux: 'M13 2 4 14h7l-1 8 10-13h-8z',
  arrange: 'M3 4h7v6H3z M14 4h7v6h-7z M3 14h7v6H3z M14 14h7v6h-7z',
  full: 'M3 9V3h6 M15 3h6v6 M21 15v6h-6 M9 21H3v-6',
  check: 'M4 12l5 5L20 6', undo: 'M4 10h10a5 5 0 0 1 0 10h-4 M9 5l-5 5 5 5',

  link: 'M10 14l4-4 M7 11l-2 2a4 4 0 0 0 6 6l2-2 M11 7l2-2a4 4 0 0 1 6 6l-2 2',
  save: 'M4 4h13l3 3v13H4z M8 4v6h7V4 M8 20v-6h8v6',
};
export function Icon({ name }) {
  return <svg aria-hidden="true" className="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round">
    <path d={shapes[name]} />
  </svg>;
}
