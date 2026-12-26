import test from 'node:test';
import assert from 'node:assert/strict';
import { districtFromComponent, nearestDistrict, originLabel } from '../public/origin.js';

test('逆地理区县识别与就近兜底', () => {
  assert.equal(districtFromComponent({ adcode: '330106', district: '西湖区' }).name, '西湖区');
  assert.equal(districtFromComponent({ district: '滨江区' }).code, '330108');
  assert.equal(districtFromComponent({ district: '海曙区' }), null);
  assert.equal(nearestDistrict(30.259, 120.130).name, '西湖区');
  assert.match(originLabel({ district: nearestDistrict(30.259, 120.130), address: '文三路', source: 'gps' }), /当前位置：西湖区/);
});
