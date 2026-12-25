import type { Target } from './nets';

const noSchematic = '当前 PCB 没有关联原理图。\n请在工程树中确认 PCB 和原理图属于同一块板。';

/** 只在当前板下找原理图，避免拿其他板的同名器件做预览。 */
export async function schematicFor(doc: IDMT_EditorDocumentItem) {
	const project = await eda.dmt_Project.getCurrentProjectInfo();
	if (!project || (doc.parentProjectUuid && doc.parentProjectUuid !== project.uuid))
		throw new Error('暂时无法读取当前 PCB 的工程信息。\n请确认工程已打开，加载完成后重新选择器件。');
	const board = project.data.find(item => 'pcb' in item && item.pcb?.uuid === doc.uuid);
	const sch = board && 'schematic' in board ? board.schematic : undefined;
	if (!sch)
		throw new Error(noSchematic);
	if (!sch.page?.length)
		throw new Error(`关联原理图「${sch.name}」没有图页。\n请添加或恢复图页后重试。`);
	return { projectId: project.uuid, sch };
}

function hasPosition(point: { x: number; y: number }): boolean {
	return Number.isFinite(point.x) && Number.isFinite(point.y);
}

interface Context { projectId: string; schematicName: string; pageName: string }

async function render(ctx: Context, current: () => boolean, title: string, cx: number, cy: number, w: number, h: number) {
	// 多取一圈电路，在窗口内看细节、平移时无需再次请求编辑器。
	const half = Math.ceil(Math.max(360, w * 1.4, h * 2.1) / 3) * 3;
	const dy = half * 2 / 3;
	const region = { minX: cx - half, maxX: cx + half, minY: cy - dy, maxY: cy + dy };
	const rendered = await eda.sch_Document.renderRegion({
		...ctx,
		width: 1800,
		format: 'png',
		region,
	});
	if (!current())
		return;
	if (!rendered.ok || !rendered.value?.size)
		throw new Error(`已在「${ctx.pageName}」找到 ${title}，但未能生成预览。\n请确认原理图已加载，再重新选择器件。`);
	const src = await new Promise<string>((resolve, reject) => {
		const reader = new FileReader();
		reader.onload = () => resolve(String(reader.result));
		reader.onerror = () => reject(new Error('读取局部图失败'));
		reader.readAsDataURL(rendered.value);
	});
	return {
		src,
		ctx,
		region,
		page: ctx.pageName,
		boxWidth: w / (2 * half),
		boxHeight: h / (2 * dy),
	};
}

/** 按位号逐页查询，区分未找到、无法定位和渲染失败。 */
export async function preview(designator: string, current: () => boolean, pinNumbers: string[] = [], tabId?: string, target?: Target) {
	const doc = await eda.dmt_SelectControl.getCurrentDocumentInfo();
	if (!doc || doc.documentType !== 3 || (tabId && doc.tabId !== tabId) || !current())
		return;
	const { projectId, sch } = await schematicFor(doc);

	for (const page of sch.page) {
		if (!current())
			return;
		if (target?.page && page.name !== target.page)
			continue;
		const ctx = { projectId, schematicName: sch.name, pageName: page.name };
		const point = target?.point;
		if (point) {
			const image = await render(ctx, current, point.label, point.x, point.y, 18, 18);
			if (!image)
				return;
			const { minX, minY, maxX, maxY } = image.region;
			const line = point.line?.map(([x, y]) => [(x - minX) / (maxX - minX), (maxY - y) / (maxY - minY)]);
			return { ...image, designator: '', value: point.label, line, warning: '', connections: [] };
		}
		const lookup = target?.partId ? { primitiveId: target.partId } : { designator };
		const part = await eda.sch_SourcePrimitiveComponent.get({ ...ctx, ...lookup });
		if (target?.partId && (!part.ok || part.value.designator !== designator))
			throw new Error('原理图器件已变化，请点击「刷新」重新读取。');
		if (!part.ok) {
			if (part.error.code === 'PRIMITIVE_NOT_FOUND')
				continue;
			if (part.error.code === 'SCHEMATIC_NOT_FOUND')
				throw new Error(noSchematic);
			if (part.error.code === 'DUPLICATE_DESIGNATOR')
				throw new Error(`图页「${page.name}」有多个 ${designator}，无法确定位置。\n请检查重复位号。`);
			if (part.error.code === 'DESIGNATOR_INVALID')
				throw new Error(`位号「${designator}」无效。\n请为器件分配有效位号并同步到 PCB。`);
			throw new Error(`无法在「${page.name}」查询 ${designator}。\n${part.error.message}`);
		}
		if (!current())
			return;

		// 库符号的锚点不一定在中心，用引脚包围框定位，给大芯片留出外围电路。
		const { x, y, properties } = part.value;
		const pins = (part.value.pins ?? []).filter(hasPosition);
		if (!pins.length && !hasPosition(part.value))
			throw new Error(`在「${page.name}」找到了 ${designator}，但没有有效坐标。\n请在原理图中检查器件位置。`);
		const active = pins.filter(p => pinNumbers.includes(String(p.pinNumber)));
		const missing = pinNumbers.filter(number => !active.some(pin => String(pin.pinNumber) === number));
		// 大器件只放大所在引脚附近，阻容等小器件仍然显示完整符号。
		const points = active.length && pins.length > 4 ? active : pins.length ? pins : [{ x, y }];
		const xs = points.map(p => p.x);
		const ys = points.map(p => p.y);
		const cx = (Math.min(...xs) + Math.max(...xs)) / 2;
		const cy = (Math.min(...ys) + Math.max(...ys)) / 2;
		const w = Math.max(...xs) - Math.min(...xs) + 18;
		const h = Math.max(...ys) - Math.min(...ys) + 18;
		const image = await render(ctx, current, designator, cx, cy, w, h);
		if (!image)
			return;
		const { minX, minY, maxX, maxY } = image.region;
		return {
			designator,
			value: properties?.Value || '',
			warning: missing.length ? `未定位到 ${missing.join('、')} 脚，请核对焊盘与引脚编号。` : '',
			...image,
			connections: active.map(pin => ({
				number: String(pin.pinNumber),
				name: pin.pinName,
				x: (pin.x - minX) / (maxX - minX),
				y: (maxY - pin.y) / (maxY - minY),
			})),
		};
	}
	if (target?.page)
		throw new Error('图页已变化，请点击「刷新」重新读取。');
	throw new Error(`在原理图「${sch.name}」中找不到 ${designator}。\n请核对两端位号，确认该器件是否只放在 PCB 上。`);
}
