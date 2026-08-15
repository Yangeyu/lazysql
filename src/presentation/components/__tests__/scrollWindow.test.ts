import { expect, test } from 'bun:test';
import { scrollWindow } from '../scrollWindow.ts';

test('scrollWindow clamps one shared vertical geometry for every overlay', () => {
  expect(scrollWindow(['a', 'b', 'c', 'd'], 99, 2)).toEqual({
    top: 2,
    maxScroll: 2,
    visible: ['c', 'd'],
  });
  expect(scrollWindow(['a'], -4, 0)).toEqual({
    top: 0,
    maxScroll: 1,
    visible: [],
  });
});
