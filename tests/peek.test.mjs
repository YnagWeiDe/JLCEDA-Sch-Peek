import assert from 'node:assert/strict';
// eslint-disable-next-line test/no-import-node-test -- 复用 Node 自带测试框架，无需引入 Vitest。
import { it } from 'node:test';
import { runInNewContext } from 'node:vm';
import { buildSync } from 'esbuild';

// 用 SDK 已有的 esbuild 加载实际源码。每次测试提供独立的 EDA 模拟对象，不连客户端。
const bundle = buildSync({
	stdin: { contents: 'export * from "./src/preview"; export * from "./src/nets"; export * from "./src/search"; export * from "./src/probe";', resolveDir: process.cwd() },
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
			async get(ctx) {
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

function withNetwork(elements, parts = {}) {
	const f = fixture([board], ctx => parts[ctx.primitiveId] ? { ok: true, value: parts[ctx.primitiveId] } : missing);
	f.eda.sch_Document.getElementsInRegion = async ctx => ({ ok: true, value: elements[ctx.pageName] || [] });
	const scan = async (current = () => true) => {
		const doc = await f.eda.dmt_SelectControl.getCurrentDocumentInfo();
		return f.searchSchematic(await f.schematicFor(doc), current, () => {});
	};
	return { ...f, scan };
}

it('空选时仅从原理图建表，按图页和自然位号排列，合并同一符号的同网引脚', async () => {
	const c2 = { type: 'Component', primitiveId: 'a', designator: 'C2' };
	const c10 = { type: 'Component', primitiveId: 'b', designator: 'C10' };
	const other = { ...c2, primitiveId: 'c' };
	const wire = { type: 'Wire', primitiveId: 'w', net: 'GND', line: [[5, 0], [0, 0], [0, 10]] };
	const f = withNetwork({
		P1: [c10, c2, wire, { type: 'NetLabel', parentId: 'w', net: 'GND', x: 2, y: 0 }, { type: 'NetFlag', net: 'GND', x: 0, y: 0 }],
		P2: [other, wire],
	}, {
		a: { ...c2, pins: [{ x: 0, y: 0, pinNumber: '12' }, { x: 0, y: 10, pinNumber: '2' }] },
		b: { ...c10, pins: [{ x: 5, y: 0, pinNumber: '1' }] },
		c: { ...other, pins: [{ x: 5, y: 0, pinNumber: '3' }] },
	});
	const { rows } = await f.scan();
	assert.equal(rows.length, 1);
	assert.equal(rows[0].targets.map(t => `${t.page}:${t.ref}.${t.pins.join(',')}`).join('/'), 'P1:C2.2,12/P1:C10.1/P2:C2.3');
	const node = rows[0].targets[2];
	const result = await f.preview(node.ref, () => true, node.pins, 'tab', node);
	assert.equal(result.page, 'P2');
	assert.equal(result.connections[0].number, '3');
});

it('没有 PCB 记录的导线、独立标签和网络符号仍可搜索和预览，不把交叉导线当成引脚', async () => {
	const f = withNetwork({
		P1: [
			{ type: 'Wire', net: 'N10', line: [[-5, 0], [5, 0]] },
			{ type: 'Wire', net: 'N2', line: [[0, -5], [0, 5]] },
			{ type: 'NetLabel', text: 'N2', x: 400, y: -100 },
			{ type: 'NetFlag', net: 'N2', x: 180, y: 100 },
		],
	});
	const { rows } = await f.scan();
	assert.equal(rows.map(r => r.name).join(','), 'N2,N10');
	assert.equal(rows[0].targets.map(t => t.point.label).join(','), '网络符号,导线,标签');
	const image = await f.preview('', () => true, [], 'tab', rows[0].targets[1]);
	assert.equal(image.line.length, 2);
	assert.equal(image.region.minX + image.region.maxX, 0);
	assert.equal(f.pages.length, 0);
});

it('跨页读取部分失败时保留可用结果，全部失败时给出明确提示', async () => {
	const f = withNetwork({});
	f.eda.sch_Document.getElementsInRegion = async ({ pageName }) => pageName === 'P2'
		? { ok: false }
		: { ok: true, value: [{ type: 'NetFlag', net: 'VDD', x: 0, y: 0 }] };
	const result = await f.scan();
	assert.match(result.warning, /P2/);
	assert.equal(result.rows[0].name, 'VDD');
	f.eda.sch_Document.getElementsInRegion = async () => {
		throw new Error('offline');
	};
	await assert.rejects(f.scan(), /无法读取原理图网络/);
});

it('切换选择会中断全图扫描，不再请求剩余引脚', async () => {
	const f = withNetwork({ P1: [
		{ type: 'NetFlag', net: 'VCC', x: 0, y: 0 },
		...Array.from({ length: 40 }, (_, i) => ({ type: 'Component', designator: `U${i}`, primitiveId: String(i) })),
	] });
	const result = await f.scan(() => !f.pages.length);
	assert.equal(result, undefined);
	assert.equal(f.pages.length, 6);
});

function withProbe(refs) {
	const f = fixture();
	const log = [];
	const image = { designator: 'R1', ctx: { projectId: 'project', pageName: 'P2' }, region: { minX: -100, maxX: 300, minY: 0, maxY: 200 } };
	f.eda.pcb_PrimitiveComponent = { getAll: () => refs.map(ref => ({
		getState_Designator: () => ref,
		getState_PrimitiveId: () => ref,
		getState_X: () => 3,
		getState_Y: () => 8,
	})) };
	f.eda.pcb_SelectControl = {
		doCrossProbeSelect([ref]) {
			log.push(ref);
			return true;
		},
		getAllSelectedPrimitives_PrimitiveId: () => log,
	};
	f.eda.pcb_Document = {
		navigateToCoordinates(x, y) {
			log.push([x, y]);
			return true;
		},
	};
	const probe = (click, tab = 'tab') => f.probePCB(image, tab, click, () => true);
	return { ...f, probe, log };
}

it('点击图片按反向 Y 坐标命中邻近器件，点击标题按当前位号选中并定位', async () => {
	const f = withProbe(['R1', 'U2']);
	f.eda.sch_Document.getElementsInRegion = ({ region, pageName }) => {
		assert.equal(pageName, 'P2');
		assert.equal((region.minX + region.maxX) / 2, 0);
		assert.equal((region.minY + region.maxY) / 2, 150);
		return { ok: true, value: [{ type: 'Component', designator: 'U2' }] };
	};
	assert.equal(await f.probe({ x: 0.25, y: 0.25 }), 'U2');
	assert.equal(await f.probe(), 'R1');
	assert.deepEqual(f.log, ['U2', [3, 8], 'R1', [3, 8]]);
});

it('空白、器件重叠、PCB 缺件或重号、已切换标签时不反选', async () => {
	const f = withProbe([]);
	const click = { x: 0.5, y: 0.5 };
	f.eda.sch_Document.getElementsInRegion = () => ({ ok: true, value: [] });
	await assert.rejects(f.probe(click), /未点中/);
	f.eda.sch_Document.getElementsInRegion = () => ({ ok: true, value: ['C1', 'C2'].map(designator => ({ type: 'Component', designator })) });
	await assert.rejects(f.probe(click), /多个器件/);
	await assert.rejects(f.probe(), /找不到/);
	const duplicate = withProbe(['R1', 'R1']);
	await assert.rejects(duplicate.probe(), /重复位号/);
	assert.equal(await duplicate.probe(undefined, 'previous-tab'), undefined);
	assert.equal(f.log.length + duplicate.log.length, 0);
});
