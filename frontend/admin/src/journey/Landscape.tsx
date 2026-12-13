import { useEffect, useRef } from 'react';

// Fixed pixel grid. A chapter seed keeps the scenery stable across renders.
function paint(c: CanvasRenderingContext2D, n: number, chapter: number) {
  let seed = 1234 + chapter;
  const rand = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  function rect(x: number, y: number, w: number, h: number, color: string) {
    c.fillStyle = color;
    c.fillRect(Math.round(x), Math.round(y), Math.round(w), Math.round(h));
  }
  const skies = [
    [
      '#172f51',
      '#213e65',
      '#385780',
      '#716f8b',
      '#b88e97',
      '#f6af84',
      '#ffdb99',
    ],
    [
      '#163750',
      '#275564',
      '#427774',
      '#60917a',
      '#a4be8d',
      '#e2cd8b',
      '#ffda91',
    ],
    [
      '#29224b',
      '#433267',
      '#654380',
      '#955a89',
      '#be7490',
      '#f5a180',
      '#ffd28c',
    ],
  ];
  skies[(chapter - 1) % skies.length].forEach((s, i) =>
    rect(0, i * 10, 384, 12, s)
  );
  for (let i = 0; i < 118; i++)
    rect(rand() * 384, rand() * 38, 1, 1, i % 2 ? '#ffe2b0' : '#789bb7');
  for (let i = -10; i <= 10; i++) {
    const w = Math.sqrt(105 - i * i);
    rect(298 - w, 23 + i, 2 * w, 1, '#ffe8b0');
  }
  for (let i = 0; i < 20; i++)
    rect(rand() * 384, 41 + rand() * 20, 10 + rand() * 25, 1, '#ffc99199');
  for (let j = 0; j < 3; j++)
    for (let x = 0; x < 384; x++)
      rect(
        x,
        56 +
          j * 9 +
          Math.sin(x * 0.054 + j * 4) * 9 +
          Math.sin(x * 0.14 + j) * 4 +
          rand() * 2,
        1,
        50,
        ['#706d87', '#3c5672', '#28495c'][j]
      );
  rect(0, 77, 384, 35, '#35627a');
  for (let i = 0; i < 450; i++) {
    const x = rand() * 384;
    rect(
      x,
      77 + rand() * 35,
      2 + rand() * 7,
      1,
      Math.abs(x - 296) < rand() * 18 ? '#ffc584' : '#588698'
    );
  }
  function tree(x: number, y: number, h: number, s: string) {
    rect(x - 1, y - h, 2, h, s);
    for (let j = 1; j < h - 3; j++) {
      const a = Math.floor(j / 6 + (j % 5) * 0.45);
      rect(x - a, y - h + j, 2 * a + 1, 1, s);
    }
  }
  for (let x = 0; x < 384; x += 3) tree(x, 78, 5 + rand() * 8, '#1b3a4d');
  for (let x = 0; x < 384; x++) {
    const y = 89 - 10 * Math.cos((x - 240) * 0.04) + Math.sin(x * 0.1) * 3;
    rect(x, y, 1, 50, '#193e44');
    rect(x, y, 1, 3, '#4b7162');
  }
  for (let j = 0; j < 32; j++)
    tree(170 + rand() * 69, 89, 9 + rand() * 25, '#102d37');
  // Lighthouse and lantern room
  for (let j = 0; j < 36; j++) {
    const w = 4 + Math.floor(j / 9);
    rect(257 - w, 49 + j, w * 2, 1, '#f5c88e');
    rect(257 + w - 4, 49 + j, 4, 1, '#aa655a');
  }
  rect(250, 48, 14, 3, '#132c3d');
  rect(252, 41, 10, 7, '#ffb641');
  rect(255, 41, 4, 7, '#fff7bd');
  rect(256, 29, 1, 7, '#162c3f');
  for (let j = 0; j < 8; j++) rect(257 - j, 33 + j, 2 * j + 1, 1, '#142f40');
  for (let y = 55; y < 79; y += 9) rect(256, y, 2, 4, '#263f52');
  for (let x = 0; x < 384; x++)
    rect(
      x,
      103 - 6 * Math.cos(x * 0.036) - Math.sin(x * 0.08) * 4,
      1,
      22,
      '#0f2834'
    );
  for (let j = 0; j < 17; j++)
    tree(348 + rand() * 38, 110, 30 + rand() * 38, '#0c2833');
  // A dotted path connects the shore to the lighthouse. Fill only the
  // segments the writer has visited and move the traveller with the trail.
  const pathY = (i: number) => 88 + Math.sin(i * 1.8) * 5 - i;
  for (let step = 0; step <= 60; step++) {
    const i = step / 10;
    if (step % 2 === 0)
      rect(349 - i * 15, pathY(i), 1, 1, i <= n ? '#ffeaaa' : '#78968b');
  }
  const travellerX = 349 - n * 15;
  const travellerY = pathY(n);
  rect(travellerX - 2, travellerY - 4, 5, 5, '#bc573c');
  rect(travellerX - 1, travellerY - 7, 3, 3, '#ffe0a4');
  rect(travellerX - 2, travellerY - 8, 5, 2, '#6f3132');
  rect(travellerX - 4, travellerY - 3, 2, 2, '#ffdb78');
  // One lamp for each article or reflection in this chapter.
  for (let i = 0; i < 6; i++) {
    const x = 349 - (i + 1) * 15,
      y = pathY(i + 1) + 2;
    if (i < n) rect(x - 2, y - 2, 6, 6, '#ffda7144');
    rect(x, y, 2, 2, i < n ? '#ffe58c' : '#75939d');
  }
  if (n === 6)
    for (let i = 0; i < 22; i++)
      rect(263, 44 - i / 2, 4 + i * 4, 1, '#fff49544');
}
export function Landscape({
  lights,
  chapter,
}: {
  lights: number;
  chapter: number;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current;
    if (!canvas || typeof CanvasRenderingContext2D === 'undefined') return;
    const context = canvas.getContext('2d');
    if (context) paint(context, lights, chapter);
  }, [lights, chapter]);
  return <canvas ref={ref} aria-hidden="true" width="384" height="112" />;
}
