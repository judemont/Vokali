export interface Palette {
  id: string;
  name: string;
  colors: [string, string, string];
  accent: string;
}

// Dark, moody, elegant — no rainbow kitsch.
export const PALETTES: Palette[] = [
  {
    id: 'ember',
    name: 'Ember',
    colors: ['#0a0608', '#3b1220', '#c26a3f'],
    accent: '#e8925a',
  },
  {
    id: 'abyss',
    name: 'Abyss',
    colors: ['#04070c', '#0d2438', '#3f7fa6'],
    accent: '#6fb7d9',
  },
  {
    id: 'moss',
    name: 'Moss',
    colors: ['#050806', '#12281c', '#4f7d5c'],
    accent: '#8fc9a0',
  },
  {
    id: 'dusk',
    name: 'Dusk',
    colors: ['#07060c', '#231638', '#7d5aa6'],
    accent: '#b394d6',
  },
];

export function hexToRgb(hex: string): [number, number, number] {
  const n = parseInt(hex.slice(1), 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

export const AUTO_ROTATE_MS = 120_000; // switch palette every ~2 min
