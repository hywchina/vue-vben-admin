export interface Point {
  x: number;
  y: number;
}

export interface Viewport {
  height: number;
  width: number;
}

export function clampFloatingPosition(
  position: Point,
  size: Viewport,
  viewport: Viewport,
  margin = 10,
): Point {
  return {
    x: Math.max(
      margin,
      Math.min(position.x, viewport.width - size.width - margin),
    ),
    y: Math.max(
      margin,
      Math.min(position.y, viewport.height - size.height - margin),
    ),
  };
}

export function assistantPanelSize(viewport: Viewport): Viewport {
  const mobile = viewport.width <= 640;
  return {
    width: mobile ? viewport.width - 20 : Math.min(430, viewport.width - 32),
    height: mobile ? viewport.height - 20 : Math.min(720, viewport.height - 48),
  };
}

// Reserve the shell's bottom-right scroll-to-top target when the panel closes.
export function assistantLauncherPosition(
  viewport: Viewport,
  dragged?: Point,
): Point {
  const position = clampFloatingPosition(
    dragged ?? { x: viewport.width - 78, y: viewport.height - 140 },
    { width: 56, height: 56 },
    viewport,
  );
  if (
    position.x + 56 > viewport.width - 80 &&
    position.y + 56 > viewport.height - 80
  ) {
    position.y = Math.max(10, viewport.height - 140);
  }
  return position;
}
