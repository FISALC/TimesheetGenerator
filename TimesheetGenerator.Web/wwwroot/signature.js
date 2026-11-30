class TimesheetSignature extends HTMLElement {
    connectedCallback() {
        if (this.canvas) return;
        const canvas = document.createElement('canvas');
        canvas.width = 1440;
        canvas.height = 720;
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
        const ink = canvas.getContext('2d', { willReadFrequently: true });
        ink.strokeStyle = ink.fillStyle = '#202033';
        ink.lineCap = ink.lineJoin = 'round';

        const strokes = [];
        let contact = null;
        const updateControls = () => {
            undo.disabled = clear.disabled = strokes.length === 0 || contact !== null;
        };
        function paint(previous, point) {
            ink.beginPath();
            if (!previous) {
                ink.arc(point.x, point.y, point.width / 2, 0, Math.PI * 2);
                ink.fill();
                return;
            }
            ink.lineWidth = (previous.width + point.width) / 2;
            ink.moveTo(previous.x, previous.y);
            ink.lineTo(point.x, point.y);
            ink.stroke();
        }
        function record(event, rect) {
            if (!rect.width || !rect.height) return;
            const stroke = strokes[strokes.length - 1];
            const previous = stroke[stroke.length - 1];
            const scale = canvas.width / rect.width;
            const point = {
                x: (event.clientX - rect.left) * scale,
                y: (event.clientY - rect.top) * canvas.height / rect.height,
                width: 2.2 * scale
            };
            if (previous && point.x === previous.x && point.y === previous.y) return;
            if (event.pointerType === 'pen') {
                // A pen reports zero pressure on lift. Keep its last width to the endpoint.
                if (event.pressure > 0) point.width *= 0.65 + 0.7 * event.pressure;
                else if (previous) point.width = previous.width;
            }
            stroke.push(point);
            paint(previous, point);
        }
        function begin(point) {
            strokes.push([]);
            record(point, canvas.getBoundingClientRect());
            updateControls();
        }
        function finish() {
            contact = null;
            updateControls();
        }
        canvas.onpointerdown = event => {
            if (contact || !event.isPrimary || (event.pointerType === 'mouse' && event.button !== 0)) return;
            contact = { pointerId: event.pointerId, type: event.pointerType };
            begin(event);
            // Touch and pen receive implicit capture. Only the mouse needs explicit capture.
            if (event.pointerType === 'mouse') canvas.setPointerCapture?.(event.pointerId);
        };
        canvas.onpointermove = event => {
            if (event.pointerId !== contact?.pointerId) return;
            const rect = canvas.getBoundingClientRect();
            // Fast curves can include several hardware samples in one browser event.
            for (const sample of event.getCoalescedEvents?.() ?? []) record(sample, rect);
            record(event, rect);
        };
        const finishPointer = event => {
            if (event.pointerId !== contact?.pointerId) return;
            if (event.type === 'pointerup') record(event, canvas.getBoundingClientRect());
            finish();
        };
        canvas.onpointerup = canvas.onpointercancel = canvas.onlostpointercapture = finishPointer;

        // Some mobile browsers deliver finger movement as Touch Events. If both
        // APIs fire, continue the same stroke using the native touch identifier.
        const handleTouch = event => {
            if (event.cancelable) event.preventDefault();
            if (event.type === 'touchstart') {
                if (contact && contact.type !== 'touch') return;
                const touch = event.changedTouches[0];
                const startedByPointer = contact !== null;
                contact = { touchId: touch.identifier };
                if (!startedByPointer) begin(touch);
                return;
            }
            if (contact?.touchId === undefined) return;
            const touch = Array.from(event.changedTouches).find(t => t.identifier === contact.touchId);
            if (!touch) return;
            if (event.type !== 'touchcancel') record(touch, canvas.getBoundingClientRect());
            if (event.type !== 'touchmove') finish();
        };
        for (const type of ['touchstart', 'touchmove', 'touchend', 'touchcancel']) {
            canvas.addEventListener(type, handleTouch, { passive: false });
        }
        undo.onclick = () => {
            strokes.pop();
            ink.clearRect(0, 0, canvas.width, canvas.height);
            for (const stroke of strokes) stroke.forEach((point, i) => paint(stroke[i - 1], point));
            updateControls();
        };
        clear.onclick = () => {
            strokes.length = 0;
            ink.clearRect(0, 0, canvas.width, canvas.height);
            updateControls();
        };
        updateControls();
    }

    async getPng() {
        const cropped = cropSignature(this.canvas);
        if (!cropped) return null;
        const png = await new Promise(resolve => cropped.toBlob(resolve, 'image/png'));
        return new Uint8Array(await png.arrayBuffer());
    }
}

function cropSignature(canvas) {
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
    const scale = Math.min(1, 880 / inkWidth, 240 / inkHeight);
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
