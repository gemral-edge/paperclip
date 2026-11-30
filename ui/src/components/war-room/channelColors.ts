export interface WarRoomChannelColorClasses {
  swatch: string;
  activeButton: string;
  activeIcon: string;
}

export const WAR_ROOM_CHANNEL_COLOR_CLASSES: Record<string, WarRoomChannelColorClasses> = {
  amber: {
    swatch: "bg-amber-500",
    activeButton: "bg-amber-500/10 text-amber-600 dark:text-amber-400 font-medium",
    activeIcon: "text-amber-500",
  },
  blue: {
    swatch: "bg-blue-500",
    activeButton: "bg-blue-500/10 text-blue-600 dark:text-blue-400 font-medium",
    activeIcon: "text-blue-500",
  },
  green: {
    swatch: "bg-green-500",
    activeButton: "bg-green-500/10 text-green-600 dark:text-green-400 font-medium",
    activeIcon: "text-green-500",
  },
  red: {
    swatch: "bg-red-500",
    activeButton: "bg-red-500/10 text-red-600 dark:text-red-400 font-medium",
    activeIcon: "text-red-500",
  },
  purple: {
    swatch: "bg-purple-500",
    activeButton: "bg-purple-500/10 text-purple-600 dark:text-purple-400 font-medium",
    activeIcon: "text-purple-500",
  },
  cyan: {
    swatch: "bg-cyan-500",
    activeButton: "bg-cyan-500/10 text-cyan-600 dark:text-cyan-400 font-medium",
    activeIcon: "text-cyan-500",
  },
  orange: {
    swatch: "bg-orange-500",
    activeButton: "bg-orange-500/10 text-orange-600 dark:text-orange-400 font-medium",
    activeIcon: "text-orange-500",
  },
  pink: {
    swatch: "bg-pink-500",
    activeButton: "bg-pink-500/10 text-pink-600 dark:text-pink-400 font-medium",
    activeIcon: "text-pink-500",
  },
  emerald: {
    swatch: "bg-emerald-500",
    activeButton: "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 font-medium",
    activeIcon: "text-emerald-500",
  },
  sky: {
    swatch: "bg-sky-500",
    activeButton: "bg-sky-500/10 text-sky-600 dark:text-sky-400 font-medium",
    activeIcon: "text-sky-500",
  },
  indigo: {
    swatch: "bg-indigo-500",
    activeButton: "bg-indigo-500/10 text-indigo-600 dark:text-indigo-400 font-medium",
    activeIcon: "text-indigo-500",
  },
  violet: {
    swatch: "bg-violet-500",
    activeButton: "bg-violet-500/10 text-violet-600 dark:text-violet-400 font-medium",
    activeIcon: "text-violet-500",
  },
  rose: {
    swatch: "bg-rose-500",
    activeButton: "bg-rose-500/10 text-rose-600 dark:text-rose-400 font-medium",
    activeIcon: "text-rose-500",
  },
  teal: {
    swatch: "bg-teal-500",
    activeButton: "bg-teal-500/10 text-teal-600 dark:text-teal-400 font-medium",
    activeIcon: "text-teal-500",
  },
  yellow: {
    swatch: "bg-yellow-500",
    activeButton: "bg-yellow-500/10 text-yellow-600 dark:text-yellow-400 font-medium",
    activeIcon: "text-yellow-500",
  },
  lime: {
    swatch: "bg-lime-500",
    activeButton: "bg-lime-500/10 text-lime-600 dark:text-lime-400 font-medium",
    activeIcon: "text-lime-500",
  },
  fuchsia: {
    swatch: "bg-fuchsia-500",
    activeButton: "bg-fuchsia-500/10 text-fuchsia-600 dark:text-fuchsia-400 font-medium",
    activeIcon: "text-fuchsia-500",
  },
  slate: {
    swatch: "bg-slate-500",
    activeButton: "bg-slate-500/10 text-slate-600 dark:text-slate-400 font-medium",
    activeIcon: "text-slate-500",
  },
  zinc: {
    swatch: "bg-zinc-500",
    activeButton: "bg-zinc-500/10 text-zinc-600 dark:text-zinc-400 font-medium",
    activeIcon: "text-zinc-500",
  },
};

export const WAR_ROOM_CHANNEL_COLOR_OPTIONS = [
  { value: "amber", label: "Vàng", cls: WAR_ROOM_CHANNEL_COLOR_CLASSES.amber.swatch },
  { value: "blue", label: "Xanh dương", cls: WAR_ROOM_CHANNEL_COLOR_CLASSES.blue.swatch },
  { value: "green", label: "Xanh lá", cls: WAR_ROOM_CHANNEL_COLOR_CLASSES.green.swatch },
  { value: "red", label: "Đỏ", cls: WAR_ROOM_CHANNEL_COLOR_CLASSES.red.swatch },
  { value: "purple", label: "Tím", cls: WAR_ROOM_CHANNEL_COLOR_CLASSES.purple.swatch },
  { value: "cyan", label: "Cyan", cls: WAR_ROOM_CHANNEL_COLOR_CLASSES.cyan.swatch },
  { value: "orange", label: "Cam", cls: WAR_ROOM_CHANNEL_COLOR_CLASSES.orange.swatch },
  { value: "pink", label: "Hồng", cls: WAR_ROOM_CHANNEL_COLOR_CLASSES.pink.swatch },
] as const;

export function normalizeWarRoomChannelColor(color?: string | null): string {
  if (!color) return "amber";
  const cleaned = color
    .trim()
    .toLowerCase()
    .replace(/^(?:bg|text)-/, "")
    .replace(/-500(?:\/\d+)?$/, "");
  return cleaned in WAR_ROOM_CHANNEL_COLOR_CLASSES ? cleaned : "amber";
}

export function getWarRoomChannelColorClasses(color?: string | null): WarRoomChannelColorClasses {
  return WAR_ROOM_CHANNEL_COLOR_CLASSES[normalizeWarRoomChannelColor(color)];
}
