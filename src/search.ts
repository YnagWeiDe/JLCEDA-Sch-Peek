import type { NetRow, Target } from './nets';
import type { schematicFor } from './preview';
import { natural } from './nets';

type Element = ISCH_DocumentRegionElement;
type Board = Awaited<ReturnType<typeof schematicFor>>;

// 区域接口只接受有限坐标。一次取一页的结构化数据，不渲染整页。
const sheet = { minX: -1000000, minY: -1000000, maxX: 1000000, maxY: 1000000 };
const key = (x: number, y: number) => `${x},${y}`;

function wireCenter(line: number[][]) {
	let [x, y] = line[0];
	let longest = 0;
	for (let i = 1; i < line.length; i++) {
		const [a, b] = line[i - 1];
		const [c, d] = line[i];
		const length = Math.hypot(c - a, d - b);
		if (length > longest) {
			longest = length;
			x = (a + c) / 2;
			y = (b + d) / 2;
		}
	}
	return { x, y };
}

// 同页按导线顶点精确匹配引脚。没有可靠引脚时保留局部连线，不按最近距离猜器件。
function pageRows(page: string, elements: Element[], parts: ISCH_SourcePrimitiveComponentDetail[]) {
	const pins = new Map<string, Array<{ part: ISCH_SourcePrimitiveComponentDetail; number: string }>>();
	for (const part of parts) {
		for (const pin of part.pins ?? []) {
			const at = key(pin.x, pin.y);
			if (!pins.has(at))
				pins.set(at, []);
			pins.get(at)!.push({ part, number: String(pin.pinNumber) });
		}
	}

	const nets = new Map<string, Element[]>();
	const wires = new Map(elements.filter(e => e.type === 'Wire').map(w => [w.primitiveId, w]));
	for (const e of elements) {
		const name = e.net || (e.type === 'NetLabel' ? e.text : '');
		if (!name)
			continue;
		const parent = e.parentId && wires.get(e.parentId);
		if (parent && parent.net === name)
			continue;
		if (!nets.has(name))
			nets.set(name, []);
		nets.get(name)!.push(e);
	}

	const rows: NetRow[] = [];
	for (const [name, group] of nets) {
		const found = new Map<string, Target>();
		const spots: Target[] = [];
		const vertices = new Set<string>();
		// 先处理导线，避免在同一个端点为网络标识再增加一站。
		for (const e of group.sort((a, b) => Number(b.type === 'Wire') - Number(a.type === 'Wire'))) {
			const line = e.line?.filter(([x, y]) => Number.isFinite(x) && Number.isFinite(y));
			const points = line?.length ? line : [[e.x!, e.y!]];
			let connected = false;
			for (const [x, y] of points) {
				if (!Number.isFinite(x) || !Number.isFinite(y))
					continue;
				const at = key(x, y);
				if (!line?.length && vertices.has(at)) {
					connected = true;
					continue;
				}
				vertices.add(at);
				for (const { part, number } of pins.get(at) ?? []) {
					const partId = part.primitiveId;
					if (!found.has(partId))
						found.set(partId, { ref: part.designator, pins: [], page, partId });
					const numbers = found.get(partId)!.pins;
					if (!numbers.includes(number))
						numbers.push(number);
					connected = true;
				}
			}
			if (connected)
				continue;
			const { x, y } = wireCenter(points);
			if (Number.isFinite(x) && Number.isFinite(y)) {
				const label = e.type === 'Wire' ? '导线' : e.type === 'NetFlag' ? '网络符号' : '标签';
				spots.push({ page, ref: '', pins: [], point: { x, y, label, line } });
			}
		}
		const targets = [...found.values()].sort((a, b) => natural(a.ref, b.ref));
		for (const target of targets) target.pins.sort(natural);
		spots.sort((a, b) => b.point!.y - a.point!.y || a.point!.x - b.point!.x);
		rows.push({ name, targets: targets.concat(spots) });
	}
	return rows;
}

export async function searchSchematic(board: Board, current: () => boolean, progress: (text: string) => void) {
	const rows = new Map<string, Target[]>();
	const skipped: string[] = [];
	let missing = 0;
	for (const page of board.sch.page) {
		if (!current())
			return;
		const ctx = { projectId: board.projectId, schematicName: board.sch.name, pageName: page.name };
		progress(`正在读取原理图「${page.name}」…`);
		const result = await eda.sch_Document.getElementsInRegion({
			...ctx,
			region: sheet,
			types: ['Component', 'Wire', 'NetLabel', 'NetFlag'] as ESCH_SourceElementType[],
		}).catch(() => undefined);
		if (!current())
			return;
		if (!result?.ok) {
			skipped.push(page.name);
			continue;
		}
		const elements = result.value;
		if (!elements.some(e => e.net || (e.type === 'NetLabel' && e.text)))
			continue;
		const components = elements.filter(e => e.type === 'Component' && e.designator);
		const parts: ISCH_SourcePrimitiveComponentDetail[] = [];
		// 4.1 的 SourceNetlist 仍未实现。按小批次读取引脚，换板或选中器件后停止发请求。
		for (let i = 0; i < components.length; i += 6) {
			if (!current())
				return;
			if (i % 48 === 0 && components.length > 48)
				progress(`正在读取「${page.name}」的引脚 ${i} / ${components.length}`);
			const batch = await Promise.all(components.slice(i, i + 6).map(c =>
				eda.sch_SourcePrimitiveComponent.get({ ...ctx, primitiveId: c.primitiveId }).catch(() => undefined),
			));
			for (const item of batch) {
				if (item?.ok && item.value.designator)
					parts.push(item.value);
				else
					missing++;
			}
		}
		if (!current())
			return;
		for (const row of pageRows(page.name, elements, parts)) {
			if (!rows.has(row.name))
				rows.set(row.name, []);
			rows.get(row.name)!.push(...row.targets);
		}
	}
	if (skipped.length === board.sch.page.length)
		throw new Error('无法读取原理图网络，请确认图页已加载，再点击「刷新」重试。');
	const warning = [
		skipped.length ? `未能读取图页 ${skipped.join('、')}` : '',
		missing ? `${missing} 个器件引脚读取失败，部分位置仅显示连线` : '',
	].filter(Boolean).join('。');
	return { rows: [...rows].sort(([a], [b]) => natural(a, b)).map(([name, targets]) => ({ name, targets })), warning };
}
