param(
    [Parameter(Mandatory = $true)]
    [string]$PlanPath
)

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

function Release-Com($obj) {
    if ($null -ne $obj) {
        try { [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($obj) } catch {}
    }
}

$planRaw = Get-Content -Path $PlanPath -Raw -Encoding UTF8
$plan = $planRaw | ConvertFrom-Json

$excel = $null
$wb = $null
$wsCash = $null
$wsBill = $null

try {
    $excel = New-Object -ComObject Excel.Application
    $excel.Visible = $false
    $excel.DisplayAlerts = $false
    $excel.ScreenUpdating = $false
    $excel.EnableEvents = $false

    $outPath = [System.IO.Path]::GetFullPath($plan.outputPath)
    $wb = $excel.Workbooks.Open($outPath)
    $excel.Calculation = -4135 # xlCalculationManual

    $targetMonth = [int]$plan.targetMonth
    $prevMonth = [int]$plan.prevMonth

    # --- 1. 현금 시트 업데이트 ---
    $wsCash = $wb.Worksheets.Item($plan.cashSheet)
    if ($wsCash.FilterMode) { try { $wsCash.ShowAllData() } catch {} }

    $wsCash.Cells.Item(1, 1).Value2 = "${targetMonth}월 정기지급 결과보고(현금성)"
    $wsCash.Cells.Item(3, 3).Value2 = "${prevMonth}월 결제금액"
    $wsCash.Cells.Item(3, 4).Value2 = "${targetMonth}월 결제금액"

    $oldCashLast = [int]$plan.oldCashLastRow
    $cashRows = @($plan.cashRows)
    $newCashCount = $cashRows.Count
    $newCashLast = 5 + $newCashCount

    # R6 서식/높이 기준 확보
    $cashRefHeight = $wsCash.Rows.Item(6).RowHeight

    # 행 수 조정 (초과 행 삭제 또는 부족 행 삽입)
    if ($oldCashLast -gt $newCashLast) {
        $delRng = $wsCash.Rows.Item("$($newCashLast + 1):$oldCashLast")
        $delRng.Delete(-4162) | Out-Null # xlUp
        Release-Com $delRng
    } elseif ($newCashLast -gt $oldCashLast) {
        $addCount = $newCashLast - $oldCashLast
        for ($i = 0; $i -lt $addCount; $i++) {
            $insRow = $wsCash.Rows.Item($oldCashLast + 1 + $i)
            $insRow.Insert(-4121, 0) | Out-Null
            Release-Com $insRow
        }
    }

    if ($newCashCount -gt 0) {
        # R6 서식을 전체 데이터 행에 일괄 적용
        $srcFmt = $wsCash.Range("A6:G6")
        $dstFmt = $wsCash.Range("A6:G$newCashLast")
        $srcFmt.Copy() | Out-Null
        $dstFmt.PasteSpecial(-4122) | Out-Null
        $wsCash.Range("A6:A$newCashLast").EntireRow.RowHeight = $cashRefHeight
        Release-Com $srcFmt
        Release-Com $dstFmt

        # 값 일괄 배열 입력 (A..E, G)
        $arrCash = New-Object 'object[,]' $newCashCount, 5
        $arrCashNote = New-Object 'object[,]' $newCashCount, 1
        for ($i = 0; $i -lt $newCashCount; $i++) {
            $item = $cashRows[$i]
            $arrCash[$i, 0] = [string]$item.buyerCode
            $arrCash[$i, 1] = [string]$item.buyerName
            $arrCash[$i, 2] = [double]$item.prevAmount
            $arrCash[$i, 3] = [double]$item.plannedAmount
            $arrCash[$i, 4] = [double]$item.confirmedAmount
            $arrCashNote[$i, 0] = $null
        }
        $rngCashVal = $wsCash.Range("A6:E$newCashLast")
        $rngCashVal.Value2 = $arrCash
        Release-Com $rngCashVal

        $rngCashNote = $wsCash.Range("G6:G$newCashLast")
        $rngCashNote.Value2 = $arrCashNote
        Release-Com $rngCashNote

        # F열 증감 수식 일괄 적용
        $wsCash.Range("F6:F$newCashLast").Formula = "=E6-D6"

        # R5 합계 수식 갱신
        $wsCash.Cells.Item(5, 3).Formula = "=SUM(C6:C$newCashLast)"
        $wsCash.Cells.Item(5, 4).Formula = "=SUM(D6:D$newCashLast)"
        $wsCash.Cells.Item(5, 5).Formula = "=SUM(E6:E$newCashLast)"
        $wsCash.Cells.Item(5, 6).Formula = "=SUM(F6:F$newCashLast)"
    }

    # --- 2. 어음 시트 업데이트 ---
    $wsBill = $wb.Worksheets.Item($plan.billSheet)
    if ($wsBill.FilterMode) { try { $wsBill.ShowAllData() } catch {} }

    $wsBill.Cells.Item(1, 1).Value2 = "${targetMonth}월 정기지급 결과보고(어음)"
    $wsBill.Cells.Item(3, 3).Value2 = "${prevMonth}월 결제금액"
    $wsBill.Cells.Item(3, 5).Value2 = "${targetMonth}월 결제금액"

    $oldBillLast = [int]$plan.oldBillLastRow
    $billRows = @($plan.billRows)
    $newBillCount = $billRows.Count
    $newBillLast = 5 + $newBillCount

    $billRefHeight = $wsBill.Rows.Item(6).RowHeight

    if ($oldBillLast -gt $newBillLast) {
        $delRng = $wsBill.Rows.Item("$($newBillLast + 1):$oldBillLast")
        $delRng.Delete(-4162) | Out-Null
        Release-Com $delRng
    } elseif ($newBillLast -gt $oldBillLast) {
        $addCount = $newBillLast - $oldBillLast
        for ($i = 0; $i -lt $addCount; $i++) {
            $insRow = $wsBill.Rows.Item($oldBillLast + 1 + $i)
            $insRow.Insert(-4121, 0) | Out-Null
            Release-Com $insRow
        }
    }

    if ($newBillCount -gt 0) {
        $srcFmtB = $wsBill.Range("A6:K6")
        $dstFmtB = $wsBill.Range("A6:K$newBillLast")
        $srcFmtB.Copy() | Out-Null
        $dstFmtB.PasteSpecial(-4122) | Out-Null
        $wsBill.Range("A6:A$newBillLast").EntireRow.RowHeight = $billRefHeight
        Release-Com $srcFmtB
        Release-Com $dstFmtB

        $arrBill = New-Object 'object[,]' $newBillCount, 8
        $arrBillNote = New-Object 'object[,]' $newBillCount, 1
        for ($i = 0; $i -lt $newBillCount; $i++) {
            $item = $billRows[$i]
            $arrBill[$i, 0] = [string]$item.buyerCode
            $arrBill[$i, 1] = [string]$item.buyerName
            if ($item.prevDueDate) {
                $arrBill[$i, 2] = ([DateTime]::ParseExact($item.prevDueDate, "yyyy-MM-dd", $null)).ToOADate()
            } else {
                $arrBill[$i, 2] = $null
            }
            $arrBill[$i, 3] = [double]$item.prevAmount
            if ($item.plannedDueDate) {
                $arrBill[$i, 4] = ([DateTime]::ParseExact($item.plannedDueDate, "yyyy-MM-dd", $null)).ToOADate()
            } else {
                $arrBill[$i, 4] = $null
            }
            $arrBill[$i, 5] = [double]$item.plannedAmount
            if ($item.confirmedDueDate) {
                $arrBill[$i, 6] = ([DateTime]::ParseExact($item.confirmedDueDate, "yyyy-MM-dd", $null)).ToOADate()
            } else {
                $arrBill[$i, 6] = $null
            }
            $arrBill[$i, 7] = [double]$item.confirmedAmount
            $arrBillNote[$i, 0] = $null
        }
        $rngBillVal = $wsBill.Range("A6:H$newBillLast")
        $rngBillVal.Value2 = $arrBill
        Release-Com $rngBillVal

        $rngBillNote = $wsBill.Range("J6:J$newBillLast")
        $rngBillNote.Value2 = $arrBillNote
        Release-Com $rngBillNote

        # I열 증감(=H6-F6) 및 K열 중복카운트(=COUNTIF($A$6:$A$end,A6)) 수식 일괄 적용
        $wsBill.Range("I6:I$newBillLast").Formula = "=H6-F6"
        $wsBill.Range("K6:K$newBillLast").Formula = "=COUNTIF(`$A`$6:`$A`$$newBillLast,A6)"

        # R5 합계 수식 갱신
        $wsBill.Cells.Item(5, 4).Formula = "=SUM(D6:D$newBillLast)"
        $wsBill.Cells.Item(5, 6).Formula = "=SUM(F6:F$newBillLast)"
        $wsBill.Cells.Item(5, 8).Formula = "=SUM(H6:H$newBillLast)"
        $wsBill.Cells.Item(5, 9).Formula = "=SUM(I6:I$newBillLast)"
    }

    # 재계산 및 결과 합계 읽기
    $excel.Calculation = -4105 # xlCalculationAutomatic
    $excel.CalculateFull()

    $res = @{
        ok = $true
        outputPath = $outPath
        cashRowCount = $newCashCount
        billRowCount = $newBillCount
        cashPrevSum = [double]$wsCash.Cells.Item(5, 3).Value2
        cashPlannedSum = [double]$wsCash.Cells.Item(5, 4).Value2
        cashConfirmedSum = [double]$wsCash.Cells.Item(5, 5).Value2
        cashDiffSum = [double]$wsCash.Cells.Item(5, 6).Value2
        billPrevSum = [double]$wsBill.Cells.Item(5, 4).Value2
        billPlannedSum = [double]$wsBill.Cells.Item(5, 6).Value2
        billConfirmedSum = [double]$wsBill.Cells.Item(5, 8).Value2
        billDiffSum = [double]$wsBill.Cells.Item(5, 9).Value2
    }

    $wb.Save()
    $res | ConvertTo-Json -Depth 4 -Compress
}
catch {
    $errObj = @{
        ok = $false
        error = $_.Exception.Message
    }
    $errObj | ConvertTo-Json -Depth 3 -Compress
    exit 1
}
finally {
    if ($null -ne $wb) { try { $wb.Close($false) } catch {} }
    if ($null -ne $excel) { try { $excel.Quit() } catch {} }
    Release-Com $wsBill
    Release-Com $wsCash
    Release-Com $wb
    Release-Com $excel
    [GC]::Collect()
    [GC]::WaitForPendingFinalizers()
}
