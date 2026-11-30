// Store strokes in pad coordinates so replay and export are independent of screen density.
const padWidth = 720;
const padHeight = 360;
const ballpointInks = {
    'Deep Blue': 'rgba(25, 51, 115, 0.94)',
    'Black': 'rgba(24, 24, 24, 0.94)'
};
let signaturePaletteId = 0;

class BallpointStroke {
    constructor(unit) {
        this.unit = unit; // Pad units per CSS pixel at pen-down.
        this.points = [];
        this.speed = 0.35;
        this.pressure = 0.5;
    }

    add(sample, time, rect, isPen) {
        const x = (sample.clientX - rect.left) * padWidth / rect.width;
        const y = (sample.clientY - rect.top) * padHeight / rect.height;
        const previous = this.points.at(-1);
        const distance = previous ? Math.hypot(x - previous.x, y - previous.y) : 0;
        const travel = distance / this.unit;
        if (previous && travel < 0.3) return;

        // Filter in physical travel distance so coalesced samples don't change the feel.
        const blend = 1 - Math.exp(-travel / 4);
        if (previous) {
            const elapsed = Math.max(1, time - previous.time);
            this.speed += blend * (Math.min(3, travel / elapsed) - this.speed);
        }
        if (isPen && sample.pressure > 0) this.pressure = sample.pressure;
        const target = this.unit * (0.42 + 0.65 / (1 + 1.7 * this.speed)) * (0.64 + 0.72 * this.pressure);
        const radius = previous ? previous.radius + blend * (target - previous.radius) : target;
        this.points.push({ x, y, radius, time, length: (previous?.length ?? 0) + distance });
    }

    // Trace a ribbon around midpoint quadratic curves. Sampling the curves also
    // lets a sparse mouse event taper over the same distance as dense pen input.
    outline(lifted, from = 0, until = this.points.length) {
        const first = this.points[0];
        const last = this.points.at(-1);
        if (first === last) {
            const path = new Path2D();
            path.arc(first.x, first.y, first.radius, 0, Math.PI * 2);
            return path;
        }

        let start = from ? midpoint(this.points[from - 1], this.points[from]) : first;
        const dabs = [];
        const unit = this.unit;
        const taperLength = Math.min(8 * unit, last.length * 0.45);
        for (let i = from; i < until; i++) {
            const control = this.points[i];
            const next = this.points[i + 1];
            const end = next ? midpoint(control, next) : last;
            const steps = Math.max(1, Math.ceil((end.length - start.length) / (2 * unit)));
            for (let j = i === from ? 0 : 1; j <= steps; j++) {
                const t = j / steps, u = 1 - t;
                const a = u * u, b = 2 * u * t, c = t * t;
                const x = a * start.x + b * control.x + c * end.x;
                const y = a * start.y + b * control.y + c * end.y;
                const length = a * start.length + b * control.length + c * end.length;
                const entry = Math.min(1, 0.6 + 0.4 * length / (3 * unit));
                const exit = lifted ? Math.min(1, 0.23 + 0.77 * (last.length - length) / taperLength) : 1;
                const radius = (a * start.radius + b * control.radius + c * end.radius) * Math.min(entry, exit);
                dabs.push({ x, y, radius });
            }
            start = end;
        }
        return inkRibbon(dabs);
    }
}

function midpoint(a, b) {
    return {
        x: (a.x + b.x) / 2, y: (a.y + b.y) / 2,
        radius: (a.radius + b.radius) / 2, length: (a.length + b.length) / 2
    };
}

// Trace the two edges in one winding. Round caps at tight bends preserve the
// footprint of the pen ball when a stroke doubles back over itself.
function inkRibbon(dabs) {
    const path = new Path2D();
    const right = [];
    const caps = [dabs[0], dabs.at(-1)];
    let lastNx = 0, lastNy = 0;

    function edge(point, nx, ny) {
        path.lineTo(point.x - nx * point.radius, point.y - ny * point.radius);
        right.push(point.x + nx * point.radius, point.y + ny * point.radius);
    }

    for (let i = 1; i < dabs.length; i++) {
        const from = dabs[i - 1], to = dabs[i];
        const dx = to.x - from.x, dy = to.y - from.y;
        const distance = Math.hypot(dx, dy);
        if (!distance) continue;
        const nx = -dy / distance, ny = dx / distance;
        if (i > 1 && nx * lastNx + ny * lastNy < 0.9) caps.push(from);
        edge(from, nx, ny);
        edge(to, nx, ny);
        lastNx = nx;
        lastNy = ny;
    }
    for (let i = right.length - 2; i >= 0; i -= 2) path.lineTo(right[i], right[i + 1]);
    path.closePath();
    for (const point of caps) {
        path.moveTo(point.x + point.radius, point.y);
        path.arc(point.x, point.y, point.radius, 0, Math.PI * 2);
    }
    return path;
}
class TimesheetSignature extends HTMLElement {
    connectedCallback() {
        if (this.canvas) return;
        const canvas = document.createElement('canvas');
        canvas.width = padWidth * 2;
        canvas.height = padHeight * 2;
        canvas.setAttribute('aria-label', 'Draw your employee signature');
        canvas.setAttribute('aria-describedby', 'draw-signature-hint');
        const surface = document.createElement('div');
        surface.className = 'ts-signature-surface';
        surface.append(canvas);
        const controls = document.createElement('div');
        controls.className = 'ts-signature-controls';
        const undo = document.createElement('button');
        undo.type = 'button';
        undo.textContent = 'Undo last stroke';
        const clear = document.createElement('button');
        clear.type = 'button';
        clear.textContent = 'Clear signature';
        controls.append(undo, clear);
        this.append(surface, controls);
        this.canvas = canvas;
        const ink = canvas.getContext('2d');
        ink.scale(canvas.width / padWidth, canvas.height / padHeight);
        const backing = document.createElement('canvas');
        backing.width = canvas.width;
        backing.height = canvas.height;
        const settledInk = backing.getContext('2d');
        settledInk.scale(backing.width / padWidth, backing.height / padHeight);
        const palette = document.createElement('div');
        palette.className = 'ts-ink-palette';
        palette.setAttribute('role', 'radiogroup');
        palette.setAttribute('aria-label', 'Ink color');
        palette.append('Ink');
        const groupName = 'signature-ink-' + ++signaturePaletteId;
        this.inkColor = ballpointInks['Deep Blue'];
        ink.fillStyle = settledInk.fillStyle = this.inkColor;
        for (const [name, color] of Object.entries(ballpointInks)) {
            const label = document.createElement('label');
            label.title = name;
            const swatch = document.createElement('input');
            swatch.type = 'radio';
            swatch.name = groupName;
            swatch.value = name;
            swatch.setAttribute('aria-label', name);
            swatch.style.setProperty('--swatch-color', color);
            swatch.checked = color === this.inkColor;
            swatch.onchange = () => {
                this.inkColor = color;
                ink.fillStyle = settledInk.fillStyle = color;
                replay();
            };
            label.append(swatch);
            palette.append(label);
        }
        controls.prepend(palette);
        let settledPoints = 0;
        const strokes = [];
        this.strokes = strokes;
        let contact = null;
        let frame = 0;
        const updateControls = () => {
            undo.disabled = clear.disabled = strokes.length === 0 || contact !== null;
        };
        function replay() {
            settledInk.clearRect(0, 0, padWidth, padHeight);
            for (const stroke of strokes) {
                if (stroke.path) settledInk.fill(stroke.path);
            }
            settledPoints = 0;
            schedulePaint();
        }
        function paint() {
            frame = 0;
            ink.clearRect(0, 0, padWidth, padHeight);
            // Keep only the moving tip live. Long strokes and earlier pen lifts
            // then cost the same per frame as the first few letters.
            const stroke = contact?.stroke;
            if (stroke && stroke.points.length - settledPoints > 64) {
                const end = stroke.points.length - 1;
                settledInk.fill(stroke.outline(false, settledPoints, end));
                settledPoints = end;
            }
            ink.drawImage(backing, 0, 0, padWidth, padHeight);
            if (stroke) ink.fill(stroke.outline(false, settledPoints));
        }
        function schedulePaint() {
            if (!frame) frame = requestAnimationFrame(paint);
        }
        function begin(sample, time, id, type) {
            const rect = canvas.getBoundingClientRect();
            if (!rect.width || !rect.height) return;
            const stroke = new BallpointStroke(padWidth / rect.width);
            stroke.add(sample, time, rect, type === 'pen');
            contact = { id, type, stroke };
            strokes.push(stroke);
            schedulePaint();
            updateControls();
        }
        function finish() {
            contact.stroke.path = contact.stroke.outline(true);
            contact = null;
            replay();
            updateControls();
        }
        canvas.onpointerdown = event => {
            if (contact || !event.isPrimary || (event.pointerType === 'mouse' && event.button !== 0)) return;
            begin(event, event.timeStamp, event.pointerId, event.pointerType);
            if (contact) canvas.setPointerCapture?.(event.pointerId);
        };
        const recordPointer = event => {
            if (event.pointerId !== contact?.id || contact.type === 'native-touch') return;
            const rect = canvas.getBoundingClientRect();
            if (!rect.width || !rect.height) return;
            for (const sample of event.getCoalescedEvents?.() ?? []) {
                contact.stroke.add(sample, sample.timeStamp, rect, contact.type === 'pen');
            }
            contact.stroke.add(event, event.timeStamp, rect, contact.type === 'pen');
            schedulePaint();
        };
        canvas.onpointermove = recordPointer;
        canvas.onpointerup = canvas.onpointercancel = canvas.onlostpointercapture = event => {
            if (event.pointerId !== contact?.id || contact.type === 'native-touch') return;
            if (event.type === 'pointerup') recordPointer(event);
            finish();
        };

        // Some mobile browsers also dispatch native touch events. Let that stream
        // take over its pointer stroke, retaining the initial sample exactly once.
        const handleTouch = event => {
            if (event.cancelable) event.preventDefault();
            if (event.type === 'touchstart') {
                const touch = event.changedTouches[0];
                if (!contact) begin(touch, event.timeStamp, touch.identifier, 'native-touch');
                else if (contact.type === 'touch') {
                    contact.type = 'native-touch';
                    contact.id = touch.identifier;
                }
                return;
            }
            if (contact?.type !== 'native-touch') return;
            const touch = Array.from(event.changedTouches).find(t => t.identifier === contact.id);
            if (!touch) return;
            const rect = canvas.getBoundingClientRect();
            if (event.type !== 'touchcancel' && rect.width && rect.height) {
                contact.stroke.add(touch, event.timeStamp, rect, false);
                schedulePaint();
            }
            if (event.type !== 'touchmove') finish();
        };
        for (const type of ['touchstart', 'touchmove', 'touchend', 'touchcancel']) {
            canvas.addEventListener(type, handleTouch, { passive: false });
        }
        undo.onclick = () => {
            strokes.pop();
            replay();
            updateControls();
        };
        clear.onclick = () => {
            strokes.length = 0;
            replay();
            updateControls();
        };
        updateControls();
    }

    async getPng() {
        if (!this.strokes.length) return null;
        const output = document.createElement('canvas');
        output.width = padWidth * 4;
        output.height = padHeight * 4;
        const ink = output.getContext('2d', { willReadFrequently: true });
        ink.scale(4, 4);
        ink.fillStyle = this.inkColor;
        for (const stroke of this.strokes) ink.fill(stroke.path ?? stroke.outline(true));
        const cropped = cropSignature(output, output.width, output.height);
        if (!cropped) return null;
        const png = await new Promise(resolve => cropped.toBlob(resolve, 'image/png'));
        return new Uint8Array(await png.arrayBuffer());
    }
}

function cropSignature(canvas, maxWidth = 880, maxHeight = 240) {
    const { width, height } = canvas;
    const pixels = canvas.getContext('2d').getImageData(0, 0, width, height).data;
    let left = width, right = -1, top = height, bottom = -1;
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            if (!pixels[(y * width + x) * 4 + 3]) continue;
            left = Math.min(left, x);
            right = Math.max(right, x);
            top = Math.min(top, y);
            bottom = y;
        }
    }
    if (right < left) return null;
    const inkWidth = right - left + 1;
    const inkHeight = bottom - top + 1;
    const scale = Math.min(1, maxWidth / inkWidth, maxHeight / inkHeight);
    const cropped = document.createElement('canvas');
    cropped.width = Math.max(1, Math.round(inkWidth * scale));
    cropped.height = Math.max(1, Math.round(inkHeight * scale));
    cropped.getContext('2d').drawImage(canvas, left, top, inkWidth, inkHeight, 0, 0, cropped.width, cropped.height);
    return cropped;
}

function removePaper(canvas) {
    const { width, height } = canvas;
    const context = canvas.getContext('2d');
    const image = context.getImageData(0, 0, width, height);
    const pixels = image.data;

    // Preserve the original colors and opacity of signatures already on transparency.
    const borderSamples = [[], [], []];
    let transparent = 0;
    function sampleBorder(i) {
        if (pixels[i + 3] < 16) {
            transparent++;
            return;
        }
        for (let c = 0; c < 3; c++) borderSamples[c].push(pixels[i + c]);
    }
    for (let x = 0; x < width; x++) {
        sampleBorder(x * 4);
        sampleBorder(((height - 1) * width + x) * 4);
    }
    for (let y = 0; y < height; y++) {
        sampleBorder(y * width * 4);
        sampleBorder(((y + 1) * width - 1) * 4);
    }
    if (transparent > (width + height) * 1.5) return;
    function median(samples) {
        samples.sort((a, b) => a - b);
        return samples[Math.floor(samples.length / 2)];
    }
    const borderColor = borderSamples.map(median);

    // Estimate paper color locally so gradual shadows and color casts drop out.
    const cols = Math.ceil(width / 128);
    const rows = Math.ceil(height / 128);
    const paper = new Uint8Array(cols * rows * 3);
    for (let row = 0; row < rows; row++) {
        for (let col = 0; col < cols; col++) {
            const samples = [[], [], []];
            for (let y = Math.floor(row * height / rows); y < (row + 1) * height / rows; y += 4) {
                for (let x = Math.floor(col * width / cols); x < (col + 1) * width / cols; x += 4) {
                    const i = (y * width + x) * 4;
                    if (pixels[i + 3] < 128) continue;
                    for (let c = 0; c < 3; c++) samples[c].push(pixels[i + c]);
                }
            }
            const tile = samples.map(median);
            // A broad pen stroke can occupy an entire tile. Use the surrounding
            // paper color there so the interior of the stroke stays filled.
            const isPaper = tile.every((value, c) => Math.abs(value - borderColor[c]) <= 64);
            paper.set(isPaper ? tile : borderColor, (row * cols + col) * 3);
        }
    }

    for (let y = 0; y < height; y++) {
        const gy = Math.max(0, Math.min(rows - 1, (y + 0.5) * rows / height - 0.5));
        const row = Math.floor(gy);
        const fy = gy - row;
        for (let x = 0; x < width; x++) {
            const gx = Math.max(0, Math.min(cols - 1, (x + 0.5) * cols / width - 0.5));
            const col = Math.floor(gx);
            const fx = gx - col;
            const tl = (row * cols + col) * 3;
            const tr = (row * cols + Math.min(col + 1, cols - 1)) * 3;
            const bl = (Math.min(row + 1, rows - 1) * cols + col) * 3;
            const br = bl + tr - tl;
            const i = (y * width + x) * 4;
            let contrast = 0;
            for (let c = 0; c < 3; c++) {
                const upper = paper[tl + c] + fx * (paper[tr + c] - paper[tl + c]);
                const lower = paper[bl + c] + fx * (paper[br + c] - paper[bl + c]);
                contrast = Math.max(contrast, Math.abs(pixels[i + c] - (upper + fy * (lower - upper))));
            }
            // Fade weak paper texture and JPEG noise without hard, jagged stroke edges.
            pixels[i + 3] *= Math.max(0, Math.min(1, (contrast - 14) / 20));
        }
    }
    context.putImageData(image, 0, 0);
}

// Keep the selection relative to the source image so it also works on a narrow screen.
class SignatureRegion extends HTMLElement {
    connectedCallback() {
        if (this.thumbnail) return;
        this.thumbnail = document.createElement('canvas');
        this.overlay = document.createElement('span');
        this.overlay.hidden = true;
        this.append(this.thumbnail, this.overlay);
        let start = null;
        let pointer = null;
        const point = event => {
            const rect = this.thumbnail.getBoundingClientRect();
            return {
                x: Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)),
                y: Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height))
            };
        };
        const rectangle = end => ({
            x: Math.min(start.x, end.x), y: Math.min(start.y, end.y),
            width: Math.abs(start.x - end.x), height: Math.abs(start.y - end.y)
        });
        this.onpointerdown = event => {
            if (event.button !== 0 || pointer !== null) return;
            pointer = event.pointerId;
            this.setPointerCapture(pointer);
            start = point(event);
        };
        this.onpointermove = event => {
            if (event.pointerId === pointer) this.showSelection(rectangle(point(event)));
        };
        this.onpointerup = event => {
            if (event.pointerId !== pointer) return;
            const box = rectangle(point(event));
            pointer = null;
            if (box.width * this.clientWidth >= 3 && box.height * this.clientHeight >= 3) {
                this.selection = box;
                this.dispatchEvent(new Event('change', { bubbles: true }));
            }
            this.showSelection(this.selection);
        };
        this.onlostpointercapture = () => {
            pointer = null;
            this.showSelection(this.selection);
        };
    }

    showSelection(box) {
        this.overlay.hidden = !box;
        if (box) Object.assign(this.overlay.style, {
            left: box.x * 100 + '%', top: box.y * 100 + '%',
            width: box.width * 100 + '%', height: box.height * 100 + '%'
        });
    }

    setSource(file, image) {
        if (this.file === file) return;
        this.file = file;
        this.selection = null;
        this.showSelection(null);
        const scale = Math.min(1, 800 / Math.max(image.naturalWidth, image.naturalHeight));
        this.thumbnail.width = Math.max(1, Math.round(image.naturalWidth * scale));
        this.thumbnail.height = Math.max(1, Math.round(image.naturalHeight * scale));
        this.thumbnail.getContext('2d').drawImage(image, 0, 0, this.thumbnail.width, this.thumbnail.height);
    }
}

customElements.define('signature-region', SignatureRegion);
customElements.define('timesheet-signature', TimesheetSignature);
window.timesheetSignature = {
    getPng: pad => pad.getPng(),

    async readUpload(input, region, useFullImage) {
        const file = input.files[0];
        if (!file) return null;
        if (file.size > 5 * 1024 * 1024) throw new Error('Signature image exceeds 5 MB.');

        const header = new Uint8Array(await file.slice(0, 8).arrayBuffer());
        const isPng = [137, 80, 78, 71, 13, 10, 26, 10].every((value, i) => header[i] === value);
        const isJpeg = header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff;
        if (!isPng && !isJpeg) throw new Error('Choose a PNG or JPEG.');

        const url = URL.createObjectURL(file);
        try {
            const image = new Image();
            image.src = url;
            await image.decode();
            if (file !== input.files[0]) return null;
            region.setSource(file, image);
            if (useFullImage) {
                region.selection = null;
                region.showSelection(null);
            }
            const box = region.selection ?? { x: 0, y: 0, width: 1, height: 1 };
            const x = box.x * image.naturalWidth, y = box.y * image.naturalHeight;
            const width = box.width * image.naturalWidth, height = box.height * image.naturalHeight;
            // Find the ink before scaling it to the worksheet, even on a full-page photo.
            const scale = Math.min(1, 2200 / Math.max(width, height));
            const canvas = document.createElement('canvas');
            canvas.width = Math.max(1, Math.round(width * scale));
            canvas.height = Math.max(1, Math.round(height * scale));
            canvas.getContext('2d', { willReadFrequently: true }).drawImage(image, x, y, width, height, 0, 0, canvas.width, canvas.height);
            removePaper(canvas);
            return cropSignature(canvas)?.toDataURL('image/png') ?? '';
        } finally {
            URL.revokeObjectURL(url);
        }
    }
};
