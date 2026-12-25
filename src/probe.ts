import type { preview } from './preview';

export type Snapshot = Pick<NonNullable<Awaited<ReturnType<typeof preview>>>, 'ctx' | 'region' | 'designator'>;
export interface Click { x: number; y: number }

// 浮窗提供相对图片的坐标。原理图的 Y 轴向上，缩放和拖动已经由图片实际边界抵消。
async function componentAt(image: Snapshot, click: Click) {
	if (!(click.x >= 0 && click.x <= 1 && click.y >= 0 && click.y <= 1))
		throw new Error('请点击图中的器件本体');
	const { minX, minY, maxX, maxY } = image.region;
	const x = minX + click.x * (maxX - minX);
	const y = maxY - click.y * (maxY - minY);
	const hit = await eda.sch_Document.getElementsInRegion({
		...image.ctx,
		types: ['Component'] as ESCH_SourceElementType[],
		region: { minX: x - 1, minY: y - 1, maxX: x + 1, maxY: y + 1 },
	});
	if (!hit.ok)
		throw new Error('无法读取点击位置，请重新预览');
	const parts = hit.value.filter(part => part.type === 'Component' && part.designator);
	if (parts.length > 1)
		throw new Error('此处有多个器件，请放大后点击器件本体');
	if (!parts.length)
		throw new Error('未点中器件，请点击符号本体或左上角的位号');
	return parts[0].designator!;
}

export async function probePCB(image: Snapshot, tabId: string, click: Click | undefined, current: () => boolean) {
	const samePCB = async () => {
		const doc = await eda.dmt_SelectControl.getCurrentDocumentInfo();
		return current() && doc?.documentType === 3 && doc.tabId === tabId
			&& (!doc.parentProjectUuid || doc.parentProjectUuid === image.ctx.projectId);
	};
	if (!await samePCB())
		return;
	const ref = click ? await componentAt(image, click) : image.designator;
	if (!ref || !current())
		return;
	const matches = (await eda.pcb_PrimitiveComponent.getAll()).filter(part => part.getState_Designator() === ref);
	if (!matches.length)
		throw new Error(`当前 PCB 找不到 ${ref}，请确认已同步器件`);
	if (matches.length > 1)
		throw new Error(`PCB 存在重复位号 ${ref}，无法确定反选目标`);
	if (!await samePCB())
		return;
	const part = matches[0];
	const ok = await eda.pcb_SelectControl.doCrossProbeSelect([ref], undefined, undefined, true, true);
	if (!current())
		return;
	if (!ok || !(await eda.pcb_SelectControl.getAllSelectedPrimitives_PrimitiveId()).includes(part.getState_PrimitiveId()))
		throw new Error(`未能在 PCB 上选中 ${ref}，请检查选择过滤器`);
	if (!await samePCB())
		return;
	const x = part.getState_X();
	const y = part.getState_Y();
	if (!Number.isFinite(x) || !Number.isFinite(y) || !await eda.pcb_Document.navigateToCoordinates(x, y))
		throw new Error(`已选中 ${ref}，但画布未能定位`);
	return ref;
}
