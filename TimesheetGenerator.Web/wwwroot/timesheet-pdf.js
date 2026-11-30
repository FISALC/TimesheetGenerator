window.downloadTimesheetPdf = async function (data, signatureBytes, fileName) {
    const { PDFDocument, PageSizes, StandardFonts, rgb } = PDFLib;
    const doc = await PDFDocument.create();
    const page = doc.addPage(PageSizes.A4);
    const [pageWidth, pageHeight] = PageSizes.A4;
    const margin = 30;
    const contentWidth = pageWidth - 2 * margin;
    const normal = await doc.embedFont(StandardFonts.Helvetica);
    const bold = await doc.embedFont(StandardFonts.HelveticaBold);
    const italic = await doc.embedFont(StandardFonts.HelveticaOblique);
    const ink = rgb(.12, .13, .15);
    const rule = rgb(.72, .73, .75);
    const white = rgb(1, 1, 1);
    doc.setTitle(`Timesheet - ${data.period}`);

    function line(x, top, width) {
        page.drawLine({ start: { x, y: pageHeight - top }, end: { x: x + width, y: pageHeight - top },
            thickness: .5, color: rule });
    }
    async function text(value, x, baseline, width, size = 9, font = normal, center = false, color = ink) {
        if (!value) return;
        value = String(value).replace(/[\r\n\t]+/g, ' ');
        let measured;
        try {
            measured = font.widthOfTextAtSize(value, size);
        } catch {
            // Browser fonts shape names and labels outside the standard PDF fonts' encoding.
            const canvas = document.createElement('canvas');
            const ctx = canvas.getContext('2d');
            const css = `${font === bold ? 'bold' : font === italic ? 'italic' : 'normal'} ${size * 4}px Arial, sans-serif`;
            ctx.font = css;
            const metrics = ctx.measureText(value);
            const w = Math.min(width, (metrics.width + 12) / 4);
            canvas.width = Math.ceil(4 * w);
            canvas.height = Math.ceil(size * 6.5);
            ctx.font = css;
            ctx.fillStyle = '#202124';
            ctx.fillText(value, 4, size * 4.5, Math.max(1, canvas.width - 8));
            const image = await doc.embedPng(canvas.toDataURL('image/png'));
            page.drawImage(image, { x: center ? x + (width - w) / 2 : x,
                y: pageHeight - baseline - (canvas.height - size * 4.5) / 4,
                width: w, height: canvas.height / 4 });
            return;
        }
        const fit = Math.min(1, width / measured);
        page.drawText(value, { x: center ? x + (width - measured * fit) / 2 : x,
            y: pageHeight - baseline, size: size * fit, font, color });
    }
    const logoResponse = await fetch('report_logo.png');
    if (logoResponse.ok) {
        const logo = await doc.embedPng(await logoResponse.arrayBuffer());
        const size = logo.scaleToFit(205, 34);
        page.drawImage(logo, { x: margin, y: pageHeight - 55, ...size });
    }
    await text('Monthly timesheet', 345, 40, 220, 19, bold);
    await text(data.period, 345, 57, 220, 11);
    line(margin, 69, contentWidth);
    for (const [i, [label, value]] of [
        ['Employee name', data.employeeName], ['Employee role', data.employeeRole],
        ['Project', data.project], ['Period', `${data.startDate} - ${data.endDate}`]
    ].entries()) {
        await text(label, margin, 83 + i * 13, 94, 9, bold);
        await text(value, margin + 98, 83 + i * 13, contentWidth - 98);
    }

    const widths = [78, 84, 69, 54, 54, 80, contentWidth - 419];
    const headers = ['Day', 'Date', 'Present / Off', 'Time in', 'Time out', 'Overtime (hrs)', 'Note'];
    const rowHeight = 14;
    let top = 135;
    async function row(values, header, fill) {
        const height = header ? 20 : rowHeight;
        if (fill) page.drawRectangle({ x: margin, y: pageHeight - top - height,
            width: contentWidth, height, color: fill });
        let x = margin;
        for (let i = 0; i < widths.length; i++) {
            await text(values[i], x + 3, top + (header ? 13 : 10), widths[i] - 6,
                8.5, header ? bold : normal, i !== 0 && i !== 6, header ? white : ink);
            x += widths[i];
        }
        top += height;
        line(margin, top, contentWidth);
    }
    await row(headers, true, rgb(.25, .25, .25));
    for (const day of data.days) {
        const fill = day.note === 'Mission' ? rgb(.89, .94, .85) :
            day.note === 'Public Holiday' ? rgb(1, .95, .8) :
            day.present === '0' && !day.note ? rgb(.99, .9, .84) : null;
        await row([day.day, day.date, day.present, day.timeIn, day.timeOut, '', day.note], false, fill);
    }
    await text(`Total working days off: ${data.daysOff}`, margin, top + 17, 250, 10, bold);
    await text('Total overtime: 0 hours', margin + 280, top + 17, 240, 10, bold);

    const blockWidth = (contentWidth - 24) / 2;
    const blockTop = top + 38;
    async function signer(x, title, name, role, employee) {
        await text(title, x, blockTop, blockWidth, 12, bold);
        line(x, blockTop + 5, blockWidth);
        for (const [i, [label, value]] of [['Name', name], ['Role', role], ['Date', data.endDate]].entries()) {
            await text(label, x, blockTop + 20 + i * 14, 35, 9, bold);
            await text(value, x + 39, blockTop + 20 + i * 14, blockWidth - 39);
        }
        await text('Signature', x, blockTop + 68, blockWidth, 9, bold);
        const box = { x, top: blockTop + 75, width: blockWidth, height: 49 };
        page.drawRectangle({ x, y: pageHeight - box.top - box.height, width: box.width, height: box.height,
            borderColor: rule, borderWidth: .6 });
        if (!employee) return;
        if (signatureBytes) {
            const signature = await doc.embedPng(signatureBytes);
            const size = signature.scaleToFit(box.width - 12, box.height - 10);
            page.drawImage(signature, { ...size, x: x + (box.width - size.width) / 2,
                y: pageHeight - box.top - (box.height + size.height) / 2 });
        } else if (data.signatureText) {
            await text(data.signatureText, x + 6, box.top + box.height / 2 + 4,
                box.width - 12, 15, italic, true);
        }
    }
    await signer(margin, 'Employee signature', data.employeeName, data.employeeRole, true);
    await signer(margin + blockWidth + 24, 'Approver signature', data.approverName, data.approverRole, false);
    await text('Classification: Internal - داخلي', margin, pageHeight - 24, contentWidth, 8);
    window.downloadBytes(fileName, await doc.save());
};
