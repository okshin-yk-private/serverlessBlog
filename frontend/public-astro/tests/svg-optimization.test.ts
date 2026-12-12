import { createRequire } from 'node:module';
import { JSDOM } from 'jsdom';
import { expect, test } from 'vitest';

test('Astro SVG optimization inlines CSS only on the matching child', () => {
  // Exercise Astro's SVGO and css-select with the scoped css-what override.
  const fromAstro = createRequire(import.meta.resolve('astro'));
  const { optimize } = fromAstro('svgo') as typeof import('svgo');
  const { data } = optimize(
    '<svg xmlns="http://www.w3.org/2000/svg">' +
      '<style>g > path.icon { fill: red }</style>' +
      '<g><path class="icon" d="M0 0h2v2z"/><path d="M5 5h2v2z"/></g></svg>',
    { plugins: ['inlineStyles'] }
  );
  const svg = JSDOM.fragment(data);
  expect(svg.querySelector('style')).toBeNull();
  const paths = svg.querySelectorAll('path');
  expect(paths).toHaveLength(2);
  expect(paths[0].style.fill).toBe('red');
  expect(paths[1].style.fill).toBe('');
});
