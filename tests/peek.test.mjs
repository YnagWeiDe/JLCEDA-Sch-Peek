import assert from 'node:assert/strict';
// eslint-disable-next-line test/no-import-node-test -- 复用 Node 自带测试框架，无需引入 Vitest。
import { it } from 'node:test';
import { runInNewContext } from 'node:vm';
import { buildSync } from 'esbuild';

// 用 SDK 已有的 esbuild 加载实际源码。每次测试提供独立的 EDA 模拟对象，不连客户端。
const bundle = buildSync({
	stdin: { contents: 'export * from "./src/preview"; export * from "./src/nets";', resolveDir: process.cwd() },
	bundle: true,
	write: false,
	format: 'iife',
	globalName: 'peek',
}).outputFiles[0].text;

const missing = { ok: false, error: { code: 'PRIMITIVE_NOT_FOUND' } };
const located = { ok: true, value: { x: 0, y: 0, pins: [] } };
const board = { pcb: { uuid: 'pcb' }, schematic: { name: '电源', page: [{ name: 'P1' }, { name: 'P2' }] } };

function fixture(data = [board], find = () => missing) {
	const pages = [];
	const regions = [];
	const eda = {
		dmt_SelectControl: { getCurrentDocumentInfo: () => ({ documentType: 3, tabId: 'tab', uuid: 'pcb' }) },
		dmt_Project: { getCurrentProjectInfo: () => ({ uuid: 'project', data }) },
		sch_SourcePrimitiveComponent: {
			get(ctx) {
				pages.push(ctx.pageName);
				return find(ctx);
			},
		},
		sch_Document: {
			renderRegion({ region }) {
				regions.push(region);
				return { ok: true, value: { size: 1 } };
			},
		},
	};
	class FileReader {
		readAsDataURL() {
			this.result = 'data:image/png;base64,AA==';
			this.onload();
		}
	}
	const api = runInNewContext(`${bundle}\npeek`, { eda, FileReader });
	const locate = (pins = []) => api.preview('C1', () => true, pins, 'tab');
	return { ...api, locate, eda, pages, regions };
}

it('游离 PCB 不跨板匹配，也不请求图像', async () => {
	const f = fixture([{ uuid: 'pcb' }, { ...board, pcb: { uuid: 'other' } }]);
	await assert.rejects(f.locate(), /当前 PCB 没有关联原理图/);
	assert.equal(f.pages.length + f.regions.length, 0);
});

it('区分无图页与工程未就绪', async () => {
	const f = fixture([{ ...board, schematic: { name: '电源', page: [] } }]);
	await assert.rejects(f.locate(), /没有图页/);
	f.eda.dmt_Project.getCurrentProjectInfo = () => undefined;
	await assert.rejects(f.locate(), /暂时无法读取/);
});

it('找不到位号时查完所有图页并显示位号', async () => {
	const f = fixture();
	await assert.rejects(f.locate(), /找不到 C1/);
	assert.deepEqual(f.pages, ['P1', 'P2']);
	assert.equal(f.regions.length, 0);
});

it('同页重复位号或坐标无效时不渲染', async () => {
	const duplicate = fixture([board], () => ({ ok: false, error: { code: 'DUPLICATE_DESIGNATOR' } }));
	await assert.rejects(duplicate.locate(), /多个 C1/);
	const invalid = fixture([board], () => ({ ok: true, value: { x: Number.NaN, y: 20, pins: [] } }));
	await assert.rejects(invalid.locate(), /没有有效坐标/);
	assert.equal(invalid.regions.length + duplicate.regions.length, 0);
});

it('坐标为零有效，跨页查找成功但引脚未匹配时明确提醒', async () => {
	const f = fixture([board], ctx => ctx.pageName === 'P2' ? located : missing);
	const result = await f.locate(['9']);
	assert.equal(result.page, 'P2');
	assert.match(result.warning, /未定位到 9 脚/);
	assert.equal(f.regions.length, 1);
});

it('渲染失败不误报器件丢失，切换标签后放弃旧请求', async () => {
	const f = fixture([board], () => located);
	f.eda.sch_Document.renderRegion = () => ({ ok: false });
	await assert.rejects(f.locate(), /未能生成预览/);
	assert.equal(await f.preview('C1', () => true, [], 'old-tab'), undefined);
	assert.equal(f.pages.length, 1);
});

it('按位号自然排序，同一器件的多个同网焊盘合并为一站', () => {
	const f = fixture();
	const index = f.buildIndex(['C10', 'C2', 'C1'].map(ref => ({
		getState_PrimitiveId: () => ref,
		getState_Designator: () => ref,
		getState_Pads: () => ['1', '2'].map(padNumber => ({ net: 'GND', padNumber, primitiveId: `p${padNumber}` })),
	})));
	const result = f.describe(index, { primitiveId: 'C1p1', primitiveType: 'Pad' });
	assert.equal(result.focus, 'GND');
	assert.equal(result.rows[0].targets.map(t => t.ref).join(','), 'C1,C2,C10');
	assert.equal(result.rows[0].targets[0].pins.join(','), '1,2');
});
