const shapes = {
  server: 'M3 3h18v7H3z M3 14h18v7H3z M6 6h2 M6 17h2 M16 6h2 M16 17h2',
  web: 'M2 4h20v16H2z M2 9h20 M5 6.5h1 M9 6.5h1 M9 12l-3 3 3 3 M15 12l3 3-3 3',
  panel: 'M3 3h7v18H3z M14 3h7v7h-7z M14 14h7v7h-7z',
  gateway: 'M3 4h18v13H3z M12 17v4 M7 21h10',
  internet: 'M3 12a9 9 0 1 0 18 0 9 9 0 1 0-18 0 M3 12h18 M12 3q-7 9 0 18 7-9 0-18',
  remna: 'M4 6h16v12H4z M7 12h3l2-4 2 8 2-4h2',
  haproxy: 'M12 4v16 M5 20h14 M4 7h16 M5 7l-3 7q3 3 6 0z M19 7l-3 7q3 3 6 0z',
  cdn: 'M3 7l9-4 9 4-9 4z M3 12l9 4 9-4 M3 17l9 4 9-4',
  block: 'M3 12a9 9 0 1 0 18 0 9 9 0 1 0-18 0 M6 6l12 12',
  arrange: 'M3 4h7v6H3z M14 4h7v6h-7z M3 14h7v6H3z M14 14h7v6h-7z',
  check: 'M4 12l5 5L20 6', undo: 'M4 10h10a5 5 0 0 1 0 10h-4 M9 5l-5 5 5 5',

  save: 'M4 4h13l3 3v13H4z M8 4v6h7V4 M8 20v-6h8v6',
};
export function Icon({ name }) {
  return <svg aria-hidden="true" className="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round">
    <path d={shapes[name]} />
  </svg>;
}
