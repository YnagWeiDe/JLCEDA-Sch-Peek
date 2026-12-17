import type { Hit } from './nets';
import { buildIndex, describe } from './nets';
import { preview, schematicFor } from './preview';

const id = 'pcb-sch-peek';
const tasks: ISYS_MessageBusTask[] = [];
let timer: ReturnType<typeof setTimeout> | undefined;
let epoch = 0;
let imageRequest = 0;
let cache: { tabId: string; index: ReturnType<typeof buildIndex> } | undefined;
let selection: (ReturnType<typeof describe> & { tabId: string }) | undefined;

let state: 'closed' | 'hidden' | 'visible' = 'closed';
let switching = false;
let dirty = false;
let binding: Promise<void> | undefined;

async function bindShortcut(): Promise<void> {
	const api = eda.sys_ShortcutKey;
	const title = '聚联 · 显示 / 隐藏原理图速览';
	const shortcutKey: TSYS_ShortcutKeys = ['SHIFT', '.'];
	// 快捷键范围中的 PCB 为 4，与当前文档类型中的 3 不同。
	const range: ESYS_ShortcutKeyEffectiveEditorRange[] = [4];
	const scene: ESYS_ShortcutKeyEffectiveEditorScene[] = [1, 2, 3, 4, 5];
	// 4.1 先排序再以 + 拼接，匹配时区分大小写。传入完整组合，避免变成 SHIFT+. 或 .+Shift。
	const legacyKey = ['Shift+.'] as unknown as TSYS_ShortcutKeys;
	const ok = typeof api.register === 'function'
		? api.register('togglePeek', { shortcutKey, title, range, scene, remark: '切换 PCB 原理图速览窗口', callFn: togglePeek })
		: await api.registerShortcutKey(legacyKey, title, togglePeek, range, scene);
	if (!ok)
		eda.sys_ToastMessage.showMessage('Shift + . 注册失败，请检查快捷键冲突，或通过高级菜单切换速览');
}

export function activate(): void {
	binding ??= bindShortcut().catch(() => {
		binding = undefined;
		eda.sys_ToastMessage.showMessage('快捷键注册失败，仍可通过高级菜单切换速览');
	});
}

function send(data: object): void {
	eda.sys_MessageBus.publish(`${id}.view`, { epoch, ...data });
}

function reset(): void {
	clearTimeout(timer);
	++epoch;
	selection = undefined;
}

function clearSelection(message = '在 PCB 上选择器件、焊盘或走线'): void {
	reset();
	send({ kind: 'clear', message });
}

async function readHit(): Promise<Hit | undefined> {
	const items = await eda.pcb_SelectControl.getAllSelectedPrimitives();
	if (items.length !== 1)
		return;
	const item = items[0];
	return {
		primitiveId: item.getState_PrimitiveId(),
		primitiveType: item.getState_PrimitiveType(),
		net: (item as Partial<IPCB_PrimitivePad>).getState_Net?.(),
		designator: (item as Partial<IPCB_PrimitiveComponent>).getState_Designator?.(),
	};
}

// 只在选择改变时建立网络列表。遍历时始终沿用原始器件的列表。
function select(hit?: Hit): void {
	reset();
	const token = epoch;
	timer = setTimeout(async () => {
		try {
			const doc = await eda.dmt_SelectControl.getCurrentDocumentInfo();
			if (token !== epoch)
				return;
			if (doc?.documentType !== 3)
				return clearSelection();
			const picked = hit ?? await readHit();
			if (token !== epoch)
				return;
			if (!picked) {
				// 即使空板没有可选器件，打开速览也应能看到缺少原理图的原因。
				await schematicFor(doc);
				if (token === epoch)
					clearSelection();
				return;
			}
			if (!cache || cache.tabId !== doc.tabId) {
				const parts = await eda.pcb_PrimitiveComponent.getAll();
				if (token !== epoch)
					return;
				cache = { tabId: doc.tabId, index: buildIndex(parts) };
			}
			selection = { tabId: doc.tabId, ...describe(cache.index, picked) };
			if (!selection.ref && !selection.focus) {
				if (picked.primitiveType === 'Component')
					return clearSelection('该 PCB 器件没有位号，无法在原理图中定位。\n请先分配位号并同步。');
				return clearSelection(selection.unconnected ? '这个焊盘没有分配网络' : undefined);
			}
			send({ kind: 'selection', ...selection });
		}
		catch (e) {
			if (token === epoch)
				clearSelection(e instanceof Error ? e.message : String(e));
		}
	}, 75);
}

function locate(req: { epoch: number; seq: number; ref: string; net: string }): void {
	const source = selection;
	if (!source || req.epoch !== epoch)
		return;
	const node = source.rows.find(r => r.name === req.net)?.targets.find(t => t.ref === req.ref);
	if (!node && (req.net || req.ref !== source.ref))
		return;
	const ticket = ++imageRequest;
	const current = () => req.epoch === epoch && ticket === imageRequest;
	clearTimeout(timer);
	timer = setTimeout(async () => {
		try {
			const image = await preview(req.ref, current, node?.pins, source.tabId);
			if (current())
				send({ kind: 'image', seq: req.seq, ...image, message: image ? '' : '请重新选择 PCB 器件' });
		}
		catch (e) {
			if (current())
				send({ kind: 'image', seq: req.seq, designator: req.ref, message: e instanceof Error ? e.message : String(e) });
		}
	}, 55);
}

function stop(): void {
	state = 'closed';
	dirty = false;
	reset();
	cache = undefined;
	for (const task of tasks.splice(0)) task.cancel();
	eda.pcb_Event.removeEventListener(id);
	eda.pcb_Event.removeEventListener(`${id}.parts`);
	eda.pcb_Event.removeEventListener(`${id}.nets`);
	eda.dmt_Event.removeEventListener(`${id}.tab`);
}

// 本机 4.1.128 的 isIFrameAlreadyExist 始终返回 false，使用窗口回调维护状态。
export async function togglePeek(): Promise<void> {
	if (switching)
		return;
	switching = true;
	try {
		activate();
		if (state === 'visible') {
			if (await eda.sys_IFrame.hideIFrame(id)) {
				state = 'hidden';
				return;
			}
			stop();
		}
		else if (state === 'hidden') {
			if (await eda.sys_IFrame.showIFrame(id)) {
				state = 'visible';
				if (dirty)
					select();
				dirty = false;
				return;
			}
			stop();
		}
		await openPeek();
	}
	catch (e) {
		eda.sys_ToastMessage.showMessage(String(e));
	}
	finally {
		switching = false;
	}
}

async function openPeek(): Promise<void> {
	const { width, height } = eda.sys_Window.getViewportSize();
	const w = Math.min(640, Math.max(500, Math.round(width * 0.52)), width - 24);
	try {
		tasks.push(eda.sys_MessageBus.subscribe(`${id}.ready`, () => select()));
		tasks.push(eda.sys_MessageBus.subscribe(`${id}.locate`, locate));
		tasks.push(eda.sys_MessageBus.subscribe(`${id}.toggle`, togglePeek));
		eda.pcb_Event.addMouseEventListener(id, 'all', (type, items) => {
			if (type === 'move')
				return;
			if (state === 'hidden') {
				dirty = true;
				return;
			}
			if (type === 'clearSelected')
				clearSelection();
			if (type !== 'selected')
				return;
			if (items.length > 1)
				return clearSelection('请单选一个器件、焊盘或走线');
			select(items[0]);
		});
		// 原理图浏览只读。PCB 编辑后下次选择时重建索引，不轮询画布。
		const invalidate = () => {
			if (state === 'hidden')
				dirty = true;
			cache = undefined;
		};
		eda.pcb_Event.addPrimitiveEventListener(`${id}.parts`, 'all', invalidate);
		eda.pcb_Event.addNetEventListener(`${id}.nets`, 'all', invalidate);
		eda.dmt_Event.addEditorTabEventListener(`${id}.tab`, 'all', (type) => {
			if (type === 'toggle') {
				invalidate();
				clearSelection();
			}
		});
		const opened = await eda.sys_IFrame.openIFrame('/iframe/index.html', w, Math.min(400, height - 130), id, {
			title: '聚联 · 原理图速览',
			grayscaleMask: false,
			x: Math.max(8, width - w - 24),
			y: 92,
			maximizeButton: false,
			minimizeButton: true,
			buttonCallbackFn: (button) => {
				if (button === 'close')
					stop();
			},
		});
		if (!opened)
			throw new Error('无法打开速览窗口');
		state = 'visible';
	}
	catch (e) {
		stop();
		eda.sys_ToastMessage.showMessage(String(e));
	}
}
