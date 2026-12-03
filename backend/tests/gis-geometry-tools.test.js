import { test, expect } from '@jest/globals';
import * as engine from '../src/services/rustgisEngine.js';

test('native coordinates create WGS84 point, line and closed polygon without saving project data', async () => {
  expect(typeof engine.geometryFromCoordinates).toBe('function');
  const point = await engine.geometryFromCoordinates({ type: 'Point', crs: 'EPSG:3826', points: [[250000, 2700000]] });
  expect(point.type).toBe('Point');
  expect(point.coordinates[0]).toBeCloseTo(121, 6);
  expect(point.coordinates[1]).toBeCloseTo(24.406111, 5);
  const line = await engine.geometryFromCoordinates({ type: 'LineString', crs: 'EPSG:4326', points: [[121, 24], [121.001, 24]] });
  expect(line.coordinates).toEqual([[121, 24], [121.001, 24]]);
  const polygon = await engine.geometryFromCoordinates({ type: 'Polygon', crs: 'EPSG:4326', points: [[121, 24], [121.001, 24], [121.001, 24.001]] });
  expect(polygon.coordinates[0]).toHaveLength(4);
  expect(polygon.coordinates[0].at(-1)).toEqual(polygon.coordinates[0][0]);
});

test('native measurements return metres and square metres rather than Mercator grid distance', async () => {
  expect(typeof engine.measureGeometry).toBe('function');
  const distance = await engine.measureGeometry({ kind: 'distance', points: [[121, 24], [121.001, 24]] });
  expect(distance.metres).toBeCloseTo(101.751775, 4);
  const area = await engine.measureGeometry({ kind: 'area', points: [[121, 24], [121.001, 24], [121.001, 24.001], [121, 24.001]] });
  expect(area.squareMetres).toBeCloseTo(11269.8026, 2);
  expect(area.perimeterMetres).toBeGreaterThan(400);
});

test('coordinate polygons reject self intersections through native geometry validation', async () => {
  for (const points of [
    [[121, 24], [121.002, 24.002], [121, 24.002], [121.001, 24]],
    [[121, 24], [121.002, 24.002], [121, 24.002], [121.002, 24]]
  ]) await expect(engine.geometryFromCoordinates({ type: 'Polygon', crs: 'EPSG:4326', points })).rejects.toMatchObject({ status: 400 });
});

test('coordinate and measurement boundaries reject unknown CRS, injection, bounds and invalid point counts', async () => {
  for (const payload of [
    { type: 'Point', crs: 'file:///secret', points: [[121, 24]] },
    { type: 'Point', crs: 'EPSG:4326', points: [[121, 24], [122, 25]] },
    { type: 'LineString', crs: 'EPSG:4326', points: [[121, 24]] },
    { type: 'Polygon', crs: 'EPSG:4326', points: [[121, 24], [122, 25]] },
    { type: 'Point', crs: 'EPSG:4326', points: [['121; rm', 24]] },
    { type: 'Point', crs: 'EPSG:4326', points: [[181, 24]] }
  ]) await expect(engine.geometryFromCoordinates(payload)).rejects.toMatchObject({ status: 400 });
  for (const payload of [
    { kind: 'height', points: [[121, 24], [122, 25]] },
    { kind: 'distance', points: [[121, Infinity], [122, 25]] },
    { kind: 'area', points: [[121, 24]] },
    { kind: 'distance', points: Array(1001).fill([121, 24]) }
  ]) await expect(engine.measureGeometry(payload)).rejects.toMatchObject({ status: 400 });
});
