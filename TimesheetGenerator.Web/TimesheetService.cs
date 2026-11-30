using System;
using System.Globalization;
using System.IO;
using System.Net.Http;
using System.Threading.Tasks;
using ClosedXML.Excel;
using DocumentFormat.OpenXml.Packaging;
using Xdr = DocumentFormat.OpenXml.Drawing.Spreadsheet;

namespace TimesheetGenerator.Web
{
    public class TimesheetService
    {
        private readonly HttpClient _httpClient;

        public TimesheetService(HttpClient httpClient)
        {
            _httpClient = httpClient;
        }

        // ====== DATA CONSTANTS ======
        public const string ProjectName = "Staff Augmentation";
        private const string SignaturePictureName = "Employee Signature";

        // ====== COLORS ======
        private static readonly XLColor HeaderBg = XLColor.FromHtml("#963634"); // Dark Red/Brown
        private static readonly XLColor TableHeaderBgFix = XLColor.FromHtml("#404040"); // Dark Grey
        private static readonly XLColor WeekendFill = XLColor.FromHtml("#FCE4D6"); // Peach - weekend
        private static readonly XLColor HolidayFill = XLColor.FromHtml("#FFF2CC"); // Light Yellow - public holiday
        private static readonly XLColor MissionFill = XLColor.FromHtml("#E2EFDA"); // Light Green - mission/business trip

        public async Task<byte[]> GenerateTimesheetBytesAsync(int year, int month, string employeeName, string employeeRole, string approverName, string approverRole,
            Dictionary<DateOnly, (DateKind Kind, LeaveType? LeaveKind)>? customDates = null, byte[]? signatureImage = null, string? signatureText = null)
        {
            using var wb = new XLWorkbook();
            var ws = wb.Worksheets.Add("Timesheet");

            // 1. Build the Layout (Headers, Logos, Static info)
            await BuildLayoutAsync(ws, year, month, employeeName, employeeRole);

            // 2. Fill Data (Days, Weekends, Hours)
            var employeeSignatureCell = FillTimesheetData(ws, year, month, employeeName, employeeRole, approverName, approverRole, customDates ?? new());
            if (signatureImage is not null)
            {
                using var imageStream = new MemoryStream(signatureImage);
                var picture = ws.AddPicture(imageStream).WithPlacement(ClosedXML.Excel.Drawings.XLPicturePlacement.Move);
                picture.Name = SignaturePictureName;
                // Size the cropped ink against the worksheet line, independently of the drawing device.
                const int padding = 6;
                const int rowHeightPixels = 72;
                var signatureLine = employeeSignatureCell.MergedRange()!;
                var lineWidth = signatureLine.Columns().Sum(col => ColumnWidthInPixels(col.WorksheetColumn()));
                var scale = Math.Min((double)(lineWidth - 2 * padding) / picture.OriginalWidth,
                    (double)(rowHeightPixels - 2 * padding) / picture.OriginalHeight);
                // Limit magnification for very small marks.
                scale = Math.Min(2, scale);
                var width = Math.Max(1, (int)Math.Round(picture.OriginalWidth * scale));
                var height = Math.Max(1, (int)Math.Round(picture.OriginalHeight * scale));
                employeeSignatureCell.WorksheetRow().Height = rowHeightPixels * 72d / 96;
                picture.WithSize(width, height).MoveTo(employeeSignatureCell, signatureLine.LastCell());
            }
            else if (!string.IsNullOrWhiteSpace(signatureText))
            {
                employeeSignatureCell.Value = signatureText.Trim();
                employeeSignatureCell.Style.Font.Italic = true;
                employeeSignatureCell.Style.Font.FontSize = 14;
                employeeSignatureCell.Style.Alignment.Horizontal = XLAlignmentHorizontalValues.Center;
                employeeSignatureCell.Style.Alignment.Vertical = XLAlignmentVerticalValues.Center;
                employeeSignatureCell.Style.Alignment.ShrinkToFit = true;
                employeeSignatureCell.WorksheetRow().Height = 24;
            }
            if (signatureImage is not null || !string.IsNullOrWhiteSpace(signatureText))
            {
                var status = employeeSignatureCell.MergedRange()!.LastCell().CellRight();
                status.Value = "Signed";
                status.Style.Font.Bold = true;
                status.Style.Font.FontColor = XLColor.FromHtml("#285640");
                status.Style.Alignment.Horizontal = XLAlignmentHorizontalValues.Center;
                status.Style.Alignment.Vertical = XLAlignmentVerticalValues.Center;
            }

            // 3. Print Settings
            ws.PageSetup.PageOrientation = XLPageOrientation.Portrait;
            ws.PageSetup.PaperSize = XLPaperSize.A4Paper;
            ws.PageSetup.FitToPages(1, 1);
            ws.PageSetup.Margins.SetLeft(0.5);
            ws.PageSetup.Margins.SetRight(0.5);
            ws.PageSetup.Margins.SetTop(0.5);
            ws.PageSetup.Margins.SetBottom(0.5);
            ws.PageSetup.CenterHorizontally = true;
            
            using var ms = new MemoryStream();
            wb.SaveAs(ms);
            if (signatureImage is not null)
                SetSignatureDrawingPosition(ms, employeeSignatureCell);
            return ms.ToArray();
        }

        private static int ColumnWidthInPixels(IXLColumn column)
        {
            // The template uses Calibri 11 at 96 dpi: 7 px per character plus 5 px padding.
            return (int)Math.Round(column.Width * 7 + 5);
        }

        private static void SetSignatureDrawingPosition(MemoryStream stream, IXLCell cell)
        {
            // ClosedXML writes the picture transform at (0,0). Some mobile previews
            // use that transform, while Excel uses the worksheet cell markers.
            stream.Position = 0;
            using var document = SpreadsheetDocument.Open(stream, true);
            var drawing = document.WorkbookPart!.WorksheetParts.Single().DrawingsPart!.WorksheetDrawing;
            var anchor = drawing.Elements<Xdr.TwoCellAnchor>().Single(a =>
                a.GetFirstChild<Xdr.Picture>()?.NonVisualPictureProperties?.NonVisualDrawingProperties?.Name?.Value == SignaturePictureName);
            anchor.EditAs = Xdr.EditAsValues.OneCell;
            var transform = anchor.GetFirstChild<Xdr.Picture>()!.ShapeProperties!.Transform2D!;
            var ws = cell.Worksheet;
            const long emusPerPixel = 9525;
            const long emusPerPoint = 12700;
            var width = transform.Extents!.Cx!.Value;
            var height = transform.Extents.Cy!.Value;
            var boxWidth = cell.MergedRange()!.Columns().Sum(col => ColumnWidthInPixels(col.WorksheetColumn())) * emusPerPixel;
            var boxHeight = (long)Math.Round(cell.WorksheetRow().Height * emusPerPoint);
            var x = (boxWidth - width) / 2;
            var y = (boxHeight - height) / 2;

            void SetMarker(Xdr.MarkerType marker, long dx, long dy)
            {
                var column = cell.Address.ColumnNumber;
                long columnWidth;
                while (dx >= (columnWidth = ColumnWidthInPixels(ws.Column(column)) * emusPerPixel))
                {
                    dx -= columnWidth;
                    column++;
                }
                marker.ColumnId!.Text = (column - 1).ToString(CultureInfo.InvariantCulture);
                marker.ColumnOffset!.Text = dx.ToString(CultureInfo.InvariantCulture);
                marker.RowOffset!.Text = dy.ToString(CultureInfo.InvariantCulture);
            }
            SetMarker(anchor.FromMarker!, x, y);
            SetMarker(anchor.ToMarker!, x + width, y + height);
            transform.Offset!.X = ws.Columns(1, cell.Address.ColumnNumber - 1).Sum(ColumnWidthInPixels) * emusPerPixel + x;
            transform.Offset.Y = (long)Math.Round(ws.Rows(1, cell.Address.RowNumber - 1).Sum(r => r.Height) * emusPerPoint) + y;
            drawing.Save();
        }

        private async Task BuildLayoutAsync(IXLWorksheet ws, int year, int month, string employeeName, string employeeRole)
        {
            // Global font settings
            ws.Style.Font.FontName = "Calibri";
            ws.Style.Font.FontSize = 11;

            // == LOGO AREA ==
            try 
            {
                // Web Way: Load from wwwroot via HttpClient
                var logoBytes = await _httpClient.GetByteArrayAsync("report_logo.png");
                using var ms = new MemoryStream(logoBytes);
                
                var picture = ws.AddPicture(ms)
                                .MoveTo(ws.Cell("A1"))
                                .Scale(0.8);
            }
            catch (Exception ex)
            {
                Console.WriteLine($"Logo load failed: {ex.Message}");
                ws.Cell("A1").Value = "VISTAS GLOBAL (Logo Missing)";
                ws.Cell("A1").Style.Font.FontSize = 24;
                ws.Cell("A1").Style.Font.FontColor = XLColor.FromHtml("#A64D4D"); // Dark Red
                ws.Cell("A1").Style.Font.Bold = true;
            }

            // == TOP INFO BLOCK (Rows 6-9) ==
            var startDate = new DateTime(year, month, 1);
            var endDate = startDate.AddMonths(1).AddDays(-1);
            string dateFmt = "d-MMM-yy";

            int r = 8; // Moved down from 6 to give Logo more space
            SetupTopInfoRow(ws, r++, "Project Name:", ProjectName);
            SetupTopInfoRow(ws, r++, "Start Date:", startDate.ToString(dateFmt));
            SetupTopInfoRow(ws, r++, "End Date:", endDate.ToString(dateFmt));
            SetupTopInfoRow(ws, r++, "Employee Name:", employeeName);
            SetupTopInfoRow(ws, r++, "Employee Role:", employeeRole);

            // Borders for top block (Rows 8-12, Cols B-H)
            var topBlock = ws.Range(8, 2, 12, 8);
            topBlock.Style.Border.OutsideBorder = XLBorderStyleValues.Thick;
            topBlock.Style.Border.InsideBorder = XLBorderStyleValues.Thin;

            // Fix specific bolding for labels
            ws.Range(8, 2, 12, 2).Style.Font.Bold = true;
        }

        private void SetupTopInfoRow(IXLWorksheet ws, int row, string label, string value)
        {
            ws.Cell(row, 2).Value = label;
            ws.Cell(row, 3).Value = value;
            // Merge value cells C to H
            ws.Range(row, 3, row, 8).Merge();
            ws.Range(row, 3, row, 8).Style.Alignment.Horizontal = XLAlignmentHorizontalValues.Left;
        }

        public record TimesheetDay(string Day, string Date, string Present, string TimeIn, string TimeOut,
            string Note, DateKind Kind)
        {
            public bool CountsAsDayOff => Kind is DateKind.Leave or DateKind.Mission;
        }

        public static IEnumerable<TimesheetDay> GetDays(int year, int month,
            Dictionary<DateOnly, (DateKind Kind, LeaveType? LeaveKind)> customDates)
        {
            for (int day = 1; day <= DateTime.DaysInMonth(year, month); day++)
            {
                var date = new DateOnly(year, month, day);
                customDates.TryGetValue(date, out var entry);
                var kind = entry.Kind;
                if (kind == DateKind.None && date.DayOfWeek is DayOfWeek.Friday or DayOfWeek.Saturday)
                    kind = DateKind.Weekend;
                var present = kind is not (DateKind.Weekend or DateKind.Holiday or DateKind.Leave);
                var note = kind switch
                {
                    DateKind.Holiday => "Public Holiday",
                    DateKind.Leave => entry.LeaveKind == LeaveType.Casual ? "Casual Leave" : "Annual Leave",
                    DateKind.Mission => "Mission",
                    _ => ""
                };
                yield return new TimesheetDay(date.ToString("dddd"), date.ToString("d-MMM-yyyy"),
                    present ? "1" : "0", present ? "7:00" : "", present ? "15:00" : "", note, kind);
            }
        }

        private IXLCell FillTimesheetData(IXLWorksheet ws, int year, int month, string employeeName, string employeeRole, string approverName, string approverRole, Dictionary<DateOnly, (DateKind Kind, LeaveType? LeaveKind)> customDates)
        {
            // Stylistic Red Bar
            int redBarRow = 14; // shifted down due to the added Employee Role row
            var redBarRange = ws.Range(redBarRow, 2, redBarRow, 8);
            redBarRange.Merge();
            redBarRange.Style.Fill.BackgroundColor = HeaderBg; // #963634
            redBarRange.Style.Border.OutsideBorder = XLBorderStyleValues.Thin;

            int headerRow = 15;
            
            // == HEADERS ==
            string[] headers = { "Day", "Date", "Days\nPresent/Off", "Time-In", "Time-Out", "OverTime\n(Hours)", "Note" };
            int col = 2; // Start at B
            
            for (int i = 0; i < headers.Length; i++)
            {
                var cell = ws.Cell(headerRow, col + i);
                cell.Value = headers[i];
                cell.Style.Fill.BackgroundColor = TableHeaderBgFix;
                cell.Style.Font.FontColor = XLColor.White;
                cell.Style.Font.Bold = true;
                cell.Style.Alignment.Horizontal = XLAlignmentHorizontalValues.Center;
                cell.Style.Alignment.Vertical = XLAlignmentVerticalValues.Center;
                cell.Style.Alignment.WrapText = true;
            }

            // Adjust column widths
            ws.Column(2).Width = 20; 
            ws.Column(3).Width = 15; 
            ws.Column(4).Width = 12; 
            ws.Column(5).Width = 10; 
            ws.Column(6).Width = 10; 
            ws.Column(7).Width = 12; 
            ws.Column(8).Width = 15; 

            // == DAYS ==
            int startRow = headerRow + 1;
            int daysInMonth = DateTime.DaysInMonth(year, month);
            int currentRow = startRow;
            int daysOffCount = 0; // Leave + Mission only (Weekend and Public Holiday excluded)

            foreach (var day in GetDays(year, month, customDates))
            {
                ws.Cell(currentRow, 2).Value = day.Day;
                ws.Cell(currentRow, 3).Value = day.Date;
                ws.Cell(currentRow, 4).Value = day.Present;
                if (day.TimeIn.Length > 0)
                {
                    ws.Cell(currentRow, 5).Value = day.TimeIn;
                    ws.Cell(currentRow, 6).Value = day.TimeOut;
                }
                if (day.Note.Length > 0) ws.Cell(currentRow, 8).Value = day.Note;

                var row = ws.Range(currentRow, 2, currentRow, 8);
                row.Style.Alignment.Horizontal = XLAlignmentHorizontalValues.Center;

                // Apply row color based on date kind
                var fillColor = day.Kind switch
                {
                    DateKind.Weekend  => WeekendFill,
                    DateKind.Holiday  => HolidayFill,
                    DateKind.Mission  => MissionFill,
                    _                 => XLColor.NoColor
                };
                if (fillColor != XLColor.NoColor)
                    row.Style.Fill.BackgroundColor = fillColor;

                if (day.CountsAsDayOff)
                    daysOffCount++;

                currentRow++;
            }

            var tableRange = ws.Range(headerRow, 2, currentRow - 1, 8);
            tableRange.Style.Border.InsideBorder = XLBorderStyleValues.Thin;
            tableRange.Style.Border.OutsideBorder = XLBorderStyleValues.Thick; 
            
            // == FOOTER SUMMARY ==
            // Summary 1
            ws.Cell(currentRow, 2).Value = "Total working Days Off in this month (Days)";
            
            // Label (B-D)
            var labelRange1 = ws.Range(currentRow, 2, currentRow, 4);
            labelRange1.Merge(); 
            labelRange1.Style.Font.Bold = true;
            labelRange1.Style.Alignment.Horizontal = XLAlignmentHorizontalValues.Left;
            
            // Value (E)
            var valueCell1 = ws.Cell(currentRow, 5);
            valueCell1.Value = daysOffCount;
            valueCell1.Style.Font.Bold = true;
            valueCell1.Style.Alignment.Horizontal = XLAlignmentHorizontalValues.Right;

            // Empty Right (F-H)
            var emptyRange1 = ws.Range(currentRow, 6, currentRow, 8);
            emptyRange1.Merge();

            // Apply Global Style to the whole row block (B-H)
            var fullRow1 = ws.Range(currentRow, 2, currentRow, 8);
            fullRow1.Style.Fill.BackgroundColor = XLColor.LightGray;
            fullRow1.Style.Border.OutsideBorder = XLBorderStyleValues.Thin;
            
            labelRange1.Style.Border.RightBorder = XLBorderStyleValues.Thin;
            valueCell1.Style.Border.RightBorder = XLBorderStyleValues.Thin;

            currentRow++;

            // Summary 2
            ws.Cell(currentRow, 2).Value = "Total Overtime (Hours)";
            
            var labelRange2 = ws.Range(currentRow, 2, currentRow, 4);
            labelRange2.Merge();
            labelRange2.Style.Font.Bold = true;
            labelRange2.Style.Alignment.Horizontal = XLAlignmentHorizontalValues.Left;
            
            var valueCell2 = ws.Cell(currentRow, 5);
            valueCell2.Value = "0"; 
            valueCell2.Style.Font.Bold = true;
            valueCell2.Style.Alignment.Horizontal = XLAlignmentHorizontalValues.Right;

            var emptyRange2 = ws.Range(currentRow, 6, currentRow, 8);
            emptyRange2.Merge();

            var fullRow2 = ws.Range(currentRow, 2, currentRow, 8);
            fullRow2.Style.Fill.BackgroundColor = XLColor.LightGray;
            fullRow2.Style.Border.OutsideBorder = XLBorderStyleValues.Thin;

            labelRange2.Style.Border.RightBorder = XLBorderStyleValues.Thin;
            valueCell2.Style.Border.RightBorder = XLBorderStyleValues.Thin;
            
            // == SIGNATURES ==
            currentRow += 3; // Gap
            var endMonthDate = new DateTime(year, month, daysInMonth);
            
            // Employee: Selected Name, Selected Role, Prefilled Date
            var employeeSignatureCell = CreateSignatureBlock(ws, currentRow, "Employee Signature:", employeeName, employeeRole, "Name:", "Role:", "Signature:", endMonthDate, includeClassification: false);
            
            currentRow += 8; 
            
            // Approver: Selected Name, Selected Role, Prefilled Date
            CreateSignatureBlock(ws, currentRow, "Approver Signature:", approverName, approverRole, "Name:", "Role:", "Signature:", endMonthDate, includeClassification: true);
            return employeeSignatureCell;
        }

        private IXLCell CreateSignatureBlock(IXLWorksheet ws, int startRow, string title, string name, string role, string label1, string label2, string label3, DateTime date, bool includeClassification)
        {
            // Title
            ws.Cell(startRow, 2).Value = title;
            ws.Cell(startRow, 2).Style.Font.Bold = true;
            ws.Cell(startRow, 2).Style.Font.Underline = XLFontUnderlineValues.Single;

            int r = startRow + 2;
            
            // Name Row
            ws.Cell(r, 2).Value = label1; 
            ws.Cell(r, 2).Style.Font.Bold = true;
            
            // Dotted line for Name
            var nameValCell = ws.Cell(r, 3);
            nameValCell.Value = name;
            nameValCell.Style.Alignment.Horizontal = XLAlignmentHorizontalValues.Center;
            ws.Range(r, 3, r, 5).Merge(); // Merge C-E for line
            ws.Range(r, 3, r, 5).Style.Border.BottomBorder = XLBorderStyleValues.Dotted;

            // Date on right
            ws.Cell(r, 7).Value = "Date:";
            ws.Cell(r, 7).Style.Font.Bold = true;
            var dateValCell = ws.Cell(r, 8);
            dateValCell.Value = date.ToString("dd-MMM-yyyy", CultureInfo.InvariantCulture); 
            dateValCell.Style.Alignment.Horizontal = XLAlignmentHorizontalValues.Center;
            ws.Cell(r, 8).Style.Border.BottomBorder = XLBorderStyleValues.Dotted;

            r += 2;
            // Role Row
            ws.Cell(r, 2).Value = label2;
            ws.Cell(r, 2).Style.Font.Bold = true;
            ws.Cell(r, 3).Value = role;
            ws.Range(r, 3, r, 5).Merge();
            ws.Range(r, 3, r, 5).Style.Alignment.Horizontal = XLAlignmentHorizontalValues.Center;
            ws.Range(r, 3, r, 5).Style.Border.BottomBorder = XLBorderStyleValues.Dotted;

            r += 2;
            // Signature Row
            var signatureCell = ws.Cell(r, 3);
            ws.Cell(r, 2).Value = label3;
            ws.Cell(r, 2).Style.Font.Bold = true;
            ws.Range(r, 3, r, 5).Merge();
            ws.Range(r, 3, r, 5).Style.Border.BottomBorder = XLBorderStyleValues.Dotted;

            if (includeClassification)
            {
                r += 2;
                // Classification Row
                ws.Cell(r, 2).Value = "Classification: Internal - داخلي";
                ws.Cell(r, 2).Style.Font.FontColor = XLColor.Blue;
            }
            return signatureCell;
        }
    }

    public enum DateKind
    {
        None,
        Weekend,
        Holiday,  // Public holiday
        Leave,    // Annual or casual leave (see LeaveType)
        Mission   // Business trip / external mission
    }

    public enum LeaveType
    {
        Annual,
        Casual
    }
}
