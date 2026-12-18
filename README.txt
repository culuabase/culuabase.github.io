CUBASE WEB STUDIO — BẢN DÙNG CHUNG (PC / LAPTOP / ANDROID TABLET)
==================================================================
Một bộ file chạy trên trình duyệt (Chrome, Edge, Firefox, Safari), tự nhận chuột hay cảm ứng.

CÁCH DÙNG TRÊN ANDROID (Chrome)
  1. Mở đường link của app (cần https, ví dụ GitHub Pages / Netlify / Cloudflare Pages: kéo thả cả thư mục lên là có link).
  2. Bấm ⬇ Cài app (hoặc menu Chrome ▸ Thêm vào Màn hình chính) để chạy toàn màn hình, dùng được cả khi mất mạng.
  3. Cảm ứng: chạm = đặt Playhead · kéo một ngón trên vùng trống = cuộn · hai ngón = zoom (pinch) ·
     kéo clip = di chuyển · nhấn giữ = menu chuột phải · nút ⛶ = toàn màn hình. Màn hình sáng khi đang phát.
  4. File xuất (WAV/AIFF) nằm trong thư mục Tải xuống.
CÁCH DÙNG TRÊN PC / LAPTOP
  Chạy  python -m http.server 8000  trong thư mục này rồi mở http://localhost:8000
  (hoặc đưa lên cùng chỗ host ở trên). Chuột phải, phím tắt và chọn thư mục lưu (Chrome/Edge) đều dùng được.

CUBASE WEB STUDIO 1.4 — AUDIO CUTTING EDITION
=============================================

CÁCH CHẠY
  Mở terminal tại thư mục này:  python -m http.server 8000
  Rồi vào http://localhost:8000 bằng Chrome / Edge / Safari.

CẮT NHẠC (quy trình nhanh)
  1. Import Audio (hoặc kéo-thả file nhạc vào trang).
  2. Bấm lên thanh ruler (hoặc vùng trống của track) để đặt Playhead.
  3. Bấm X (hoặc nút "Cắt tại Playhead") — cắt clip đang chọn, nếu không chọn gì thì cắt mọi clip dưới Playhead.
  4. Bỏ một đoạn: chọn tool Range (phím 2), kéo trên timeline, rồi
       - "Xoá vùng"  (Delete)        : xoá, chừa khoảng trống
       - "Xoá + dồn" (Shift+Delete)  : xoá và kéo phần sau lên sát
  5. Fade In / Fade Out (bấm lần nữa để bỏ) hoặc kéo núm tròn vàng ở góc clip đang chọn.
     Crossfade: kéo clip sau đè lên đuôi clip trước, chọn cả hai (Ctrl/Shift+click) rồi bấm Crossfade.
  6. Export WAV để lưu kết quả (đã tính cắt, fade, mute/solo, volume, pan).

PHÍM TẮT
  X cắt · S Solo track · 1 Select · 2 Range · 3 Split · 4 Mute · Space Play/Pause · Home về đầu
  Delete xoá · Shift+Delete xoá+dồn · Ctrl+Z / Ctrl+Y undo/redo · Ctrl+D nhân bản
  Ctrl+A chọn tất cả · Ctrl+S lưu · Esc bỏ chọn · Ctrl+lăn chuột zoom

BẢN 1.8 — GIAO DIỆN CUBASE + AUDIO MIXDOWN ĐẦY ĐỦ
  - Giao diện: màu xám Cubase, màu riêng cho từng track (thanh màu ở danh sách track, clip, kênh mixer),
    nút active màu xanh, đồng hồ Position kèm hiển thị Bar.Beat.Tick.
  - Export Audio Mixdown — mọi mục đều hoạt động:
    Preset (có sẵn 5 preset + lưu/xoá preset riêng, nhớ cấu hình lần trước) · Channel Selection (chọn track,
    Chọn tất cả / Bỏ chọn, mỗi track một file riêng → tự gói .zip) · Name + thêm ngày giờ · Path / Browse
    (chọn thư mục lưu, cần Chrome/Edge; không có thì vào Downloads) · File format WAV / AIFF · Sample rate
    44.1 / 48 / 88.2 / 96 kHz · Bit depth 16 / 24 / 32-float · Stereo / Mono · Normalize với mức dB tuỳ chỉnh ·
    Dither TPDF (16 bit) · Export range + ô Left / Right nhập tay · Import kết quả vào project thành track mới ·
    Đóng hộp thoại sau khi export · hiển thị dung lượng ước tính.
  - Chưa có MP3 / FLAC / Ogg (cần thư viện mã hoá) và Real-time export.

BẢN 1.7 — MENU CHUỘT PHẢI
  - Chuột phải trên clip: cắt tại vị trí click / tại Playhead, Cut / Copy / Paste / Duplicate / Delete,
    Mute clip, Fade In / Out, Crossfade, đổi tên clip, đặt Locators theo clip, export clip.
  - Chuột phải vùng trống: đặt Playhead, Paste tại đây, đặt Left / Right Locator, chọn tất cả, import audio,
    thêm track. Nếu click trong vùng Range: Split Range, xoá vùng, xoá + dồn, Locators = vùng, export vùng.
  - Chuột phải trên ruler: đặt Playhead / Locator tại điểm click. Trên danh sách track: Mute, Solo, đổi tên, xoá track.
  - Thêm Ctrl+X (cut clip).

BẢN 1.6 — GIỐNG CUBASE 15
  - Track stereo hiển thị 2 sóng âm: kênh L ở trên, kênh R ở dưới, có đường phân cách.
  - Left / Right Locator: cờ L và R trên ruler (kéo để đổi, có snap), ô nhập thời gian ở thanh Transport.
    Nút →L/R hoặc phím P: đặt Locators theo vùng chọn / clip đang chọn. Nút ⟲: Locators = toàn bộ dự án.
  - File ▸ Export ▸ Audio Mixdown… (Ctrl+Shift+E): tên file, định dạng WAV / AIFF, vùng xuất
    (giữa Locators / toàn bộ / vùng chọn), sample rate 44.1-96 kHz, 16 / 24 / 32-float bit,
    Stereo / Mono, Normalize, chọn track đưa vào mixdown.
  - "Loop L–R" lặp đoạn giữa hai Locator.

BỔ SUNG (bản 1.5)
  - Export vùng: xuất riêng đoạn đang chọn bằng Range tool.
  - Loop vùng: tick "Loop vùng" để nghe lặp đoạn đang chọn.
  - Kéo clip lên/xuống để chuyển sang track khác (Undo hoạt động đúng).
  - Ctrl+C / Ctrl+V: copy và dán clip tại Playhead. Mũi tên trái/phải: dịch Playhead 0.1s (Shift: 1s).
  - Fit: thu vừa toàn bộ dự án. Xoá track trong Inspector. Cảnh báo khi đóng trang mà chưa lưu.
  - Ruler hiện thêm mốc thời gian (phút:giây).

CÁC LỖI ĐÃ SỬA SO VỚI BẢN TRƯỚC
  - Phát nhạc: bỏ chuỗi hiệu ứng vocal (HPF/EQ/Compressor/Reverb) đang chạy trên cả beat; mở khoá
    AudioContext ngay lần chạm đầu tiên; fade tính lại đúng; sửa chồng chéo vòng lặp animation;
    sửa mute/solo/volume khi đang phát; chỉnh sửa lúc đang phát sẽ tự cập nhật.
  - Nút Fade In / Fade Out / Crossfade trước đây gọi hàm chưa tồn tại → đã viết.
  - Split Range bị lỗi biến; đã viết lại. Tool Split không còn bật hộp thoại báo lỗi.
  - Playhead / vùng chọn không còn lệch khi đã cuộn ngang.
  - Trim đầu clip không còn kéo vượt quá đầu file gốc (trước đây gây offset âm).
  - Kéo nhóm clip đã chọn hoạt động đúng; click không kéo không còn tạo bước Undo rỗng.
  - Núm Fade luôn kéo được (trước đây độ rộng 0 nên không bắt được).
  - Timeline tự dài theo dự án (trước đây giới hạn ~150 giây); waveform chỉ vẽ phần đang nhìn thấy
    nên bài dài vẫn mượt; track list và lane thẳng hàng, cuộn đồng bộ.
  - Snap theo phách thật (Bar, 1/4, 1/8, 1/16...) thay vì nhãn sai.

LƯU Ý
  - Chỉnh sửa không phá huỷ: file gốc giữ nguyên.
  - Phần thu âm vẫn còn trong code nhưng chưa được hoàn thiện ở bản này.

Mới: công cụ Split (3) hiện đường căn dọc theo Snap; zoom 0.5–3000 px/s (vạch giây khi zoom gần); thả file nhạc vào vùng trống = tạo track mới, kéo clip xuống dưới track cuối = tạo track mới.

Mới: Clip Gain (menu chuột phải hoặc Alt+↑/↓ ±1 dB, hiện dB trên clip), Normalize clip (-1 dBFS), công cụ Erase (phím 5).

Mới: Bounce Selection (nút Bounce / menu chuột phải), Touchpad ảo (nút 🖱 Chuột trên thanh trên cùng): 1 ngón di chuyển, chạm = click, chạm 2 lần rồi kéo = kéo-thả, 2 ngón cuộn, chạm 2 ngón = chuột phải, nút Trái/Phải.

Đổi: các công cụ cắt/sửa (Cắt tại Playhead, Split Range, Xoá vùng, Xoá + dồn, Fade In/Out, Crossfade, Duplicate, Bounce) nằm trong menu Edit trên thanh menu.

Mới: Channel EQ 4 băng cho từng track (nút EQ ở Inspector / MixConsole / menu chuột phải track): kéo điểm trên đồ thị, lăn chuột chỉnh Q, preset, có trong file xuất.

Mới: Send Reverb/Delay cho từng track (Inspector > SENDS), chọn màu track (Inspector > MÀU TRACK), nút ⏱ Time / ♩ Bars đổi hiển thị ruler và Snap (mặc định Time).

Đổi: Inspector làm lại theo Cubase (header màu, M/S/●/EQ, Vol/Pan, I/O, các mục gập được có nút bật/tắt: Equalizers, Inserts, Sends, Fader, Màu track). Sends dùng 4 slot chọn bus; chỉ còn FX Delay, Reverb sẽ thêm sau.

Mới: bảng Chuột ảo đổi được kích thước (Nhỏ/Vừa/Lớn, kéo góc phải-dưới, nút − thu gọn); nhớ cỡ đã chọn.

Mới: đổi bề ngang Inspector và cột Track bằng thanh chia kéo được (double-click: về mặc định) + thanh Track Width cạnh Track Height; kích thước được nhớ.

Mới: Insert plugin 'Pitch Shift' (nâng/hạ tone ±12 nửa cung + fine ±100 cent + mix). Slot Insert mặc định trống; chọn plugin trong slot thì mở cửa sổ plugin nổi như VST (nút e mở lại).

Mới: Pitch Shift Stereo kiểu plugin VST (Transpose Semitones/Cents/Interval, Source/Destination Freq, fader Ratio, Mode Transient/Normal/Smooth, preset, Undo/Redo, Setup A/B, A->B, Load/Save, ?). Thuật toán: phase vocoder khoá pha theo đỉnh phổ + giữ transient, chồng 8 lần.

Mới: Insert/Send gọn hơn; vùng dưới (MixConsole) và thanh trạng thái gọn cho điện thoại; sửa menu chuột phải bị đóng khi dùng chuột ảo (giữ nút Phải, kéo tới mục, nhả để chọn).

Mới: bỏ slider Track Height/Width (kéo trực tiếp, có dấu nhận biết); Transport một hàng 40px; selectionInfo chuyển xuống thanh trạng thái.

Mới: đổi tên logo thành Culửabase; menu File/Edit/Studio/Help nằm chung hàng trên cùng; MixConsole, Phím tắt, Hướng dẫn là bảng nổi mở từ Studio / Help (F3 mở MixConsole).

Mới: nút Time/Snap gộp một nút (bấm mở bảng chọn); bỏ Delete/Copy/Paste khỏi thanh công cụ (có trong Edit và bảng nút ảo bên trái khi bật Chuột); sửa File/Edit không mở trên cảm ứng; kéo vùng trống để cuộn; logo gọn hơn.

Mới: Snap lên thanh trên cùng; Save/Export vào File; nút Add Track thay chữ TRACK LIST; bỏ nút e và EQ ở Inspector; đổi tên track trực tiếp (nhấn đúp, hoặc chạm lần nữa khi đã chọn); icon mới cho công cụ Range và Erase; tự vào lại toàn màn hình sau khi chọn file.

Mới: logo - chữ l là cây đuốc với ngọn lửa chuyển động (tắt khi hệ thống bật giảm chuyển động).

Mới: Marker trên ruler (Insert thêm, [ ] nhảy, bấm cờ để nhảy, chuột phải cờ đổi tên/xoá; lưu trong dự án).

Mới: sửa lỗi mất tiếng khi bấm timeline liên tục lúc đang phát với Pitch Shift; bấm ruler hoặc bấm lên clip (không kéo) lúc đang phát thì nhạc phát tiếp từ chỗ bấm.

Mới: plugin Hall Reverb (đủ thông số: Predelay, Reverb Time, Rvb Out Freq, Diffusion, RT HiCut, BassRT, Tail Width, Early Level, Mix; bộ lọc Early/Late: type, Level, Freq, Shelf; preset, Compare, Store; meter IN/OUT). Dùng được như kênh FX (Send ▸ FX 1 · Hall Reverb, nút e để mở, có strip FX 1 trong MixConsole) và như Insert.

Sửa: cửa sổ Hall Reverb không còn bị kéo giãn xuống (canvas không còn ảnh hưởng bố cục, vùng giữa có chiều cao cố định).

Mới: plugin Noise Suppressor (kiểu NS1: một fader 0-100, Stereo/Mono, đồng hồ ngưỡng) trong Insert + bù độ trễ plugin (PDC) khi phát và xuất; sửa +3 dB khi track mono dùng plugin.

Phiên bản 0.10: thêm số phiên bản (góc logo + tiêu đề trang). Mỗi lần cập nhật đổi APP_VERSION trong app.js và CACHE trong sw.js.

Phiên bản 0.11: bỏ nút Fit (phím F vẫn thu vừa dự án); nút 'Toàn màn hình' có chữ; các nút ảo gom vào nút 'Tool ảo' (bảng nút vuông bo góc, kéo được, nhớ vị trí); bàn Chuột ảo mặc định cỡ Vừa; logo mới.

Phiên bản 0.12: bỏ hàng thanh công cụ; công cụ + Undo/Redo xuống thanh Transport (giữa đồng hồ và Play); Import Audio thay chỗ 'Arrangement / Beat Editing'; Snap ra cuối hàng PROJECT; bỏ cụm zoom px/s trên cùng; sửa bấm bằng chuột ảo làm đóng popover Snap.
