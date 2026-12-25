export interface Hit {
	primitiveId: string;
	primitiveType: string;
	designator?: string;
	parentComponentDesignator?: string;
	parentComponentPrimitiveId?: string;
	net?: string;
}

export const natural = new Intl.Collator('en', { numeric: true }).compare;

export interface Target {
	ref: string;
	pins: string[];
	page?: string;
	partId?: string;
	point?: { x: number; y: number; label: string; line?: number[][] };
}

export interface NetRow {
	name: string;
	targets: Target[];
}

// 一次读取各器件的焊盘摘要。网络按位号去重，保留同一器件的全部同网引脚。
export function buildIndex(parts: IPCB_PrimitiveComponent[]) {
	const pads = new Map<string, { ref: string; net: string }>();
	const ids = new Map<string, string>();
	const byRef = new Map<string, Set<string>>();
	const byNet = new Map<string, Map<string, Set<string>>>();
	for (const part of parts) {
		const ref = part.getState_Designator();
		if (!ref)
			continue;
		const id = part.getState_PrimitiveId();
		ids.set(id, ref);
		const names = new Set<string>();
		byRef.set(ref, names);
		for (const pad of part.getState_Pads() ?? []) {
			const net = pad.net || '';
			// getState_Pads 返回封装内局部 ID，选中事件使用带器件前缀的完整 ID。
			pads.set(id + pad.primitiveId, { ref, net });
			if (!net)
				continue;
			names.add(net);
			if (!byNet.has(net))
				byNet.set(net, new Map());
			const nodes = byNet.get(net)!;
			if (!nodes.has(ref))
				nodes.set(ref, new Set());
			if (pad.padNumber)
				nodes.get(ref)!.add(String(pad.padNumber));
		}
	}
	return { pads, ids, byRef, byNet };
}

export function describe(index: ReturnType<typeof buildIndex>, hit: Hit) {
	const pad = index.pads.get(hit.primitiveId);
	const ref = pad?.ref || hit.parentComponentDesignator || index.ids.get(hit.parentComponentPrimitiveId ?? '')
		|| hit.designator || index.ids.get(hit.primitiveId) || '';
	const isPad = !!pad || hit.primitiveType === 'ComponentPad' || hit.primitiveType === 'Pad';
	const focus = hit.primitiveType === 'Component' && !pad ? '' : pad?.net || hit.net || '';
	const names = new Set(index.byRef.get(ref));
	if (focus)
		names.add(focus);
	const rows = [...names].sort(natural).map((name) => {
		const nodes = index.byNet.get(name);
		const targets = [...(nodes?.keys() ?? [])].sort(natural).map(designator => ({
			ref: designator,
			pins: [...nodes!.get(designator)!].sort(natural),
		}));
		return { name, targets };
	});
	return { ref, focus, rows, unconnected: isPad && !focus };
}
