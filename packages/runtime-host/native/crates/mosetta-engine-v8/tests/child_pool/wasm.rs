//! Minimal MVP WebAssembly binary matching `mosetta-docs/.audit/2026-12-28-rt-workers/resize.c`
//! and the synthetic 128x96 -> 64x48 RGB fixture from PM-0177.

pub const INPUT_WIDTH: usize = 128;
pub const INPUT_HEIGHT: usize = 96;
pub const OUTPUT_WIDTH: usize = 64;
pub const OUTPUT_HEIGHT: usize = 48;
pub const INPUT_BYTES: usize = INPUT_WIDTH * INPUT_HEIGHT * 3;
pub const OUTPUT_BYTES: usize = OUTPUT_WIDTH * OUTPUT_HEIGHT * 3;
pub const HALF_INPUT_BYTES: usize = INPUT_BYTES / 2;
pub const HALF_OUTPUT_BYTES: usize = OUTPUT_BYTES / 2;
pub const SRC_OFFSET: usize = 131_072;
pub const DEST_OFFSET: usize = 196_608;

/// Reference SHA-256 of the 9,216-byte 64x48 RGB output from PM-0177 (`host.rs`).
pub const EXPECTED_RESIZE_SHA256: &str =
    "8d1f885d7560421638941c8ce2f730305598a9451b43c04ced31f04243826a79";

/// Synthetic 128x96 RGB fixture matching `host.rs` (`[(x/2), (y/2), 77]`).
pub fn synthetic_rgb_128x96() -> Vec<u8> {
    (0..INPUT_WIDTH * INPUT_HEIGHT)
        .flat_map(|i| [((i % INPUT_WIDTH) / 2) as u8, (i / (INPUT_WIDTH * 2)) as u8, 77u8])
        .collect()
}

/// Build a valid WebAssembly MVP module exporting `resize(first: i32, end: i32)`
/// over imported memory `("env", "memory")` (min 4 pages = 256 KiB).
///
/// Exact semantics of `resize.c`:
/// ```c
/// if (first >= end || end > 48) return;
/// for (unsigned y = first; y < end; ++y)
///   for (unsigned x = 0; x < 64; ++x)
///     for (unsigned c = 0; c < 3; ++c)
///       dest[(64*y + x)*3 + c] = src[(128*(2*y) + 2*x)*3 + c];
/// ```
pub fn build_resize_wasm() -> Vec<u8> {
    let mut out = vec![0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];

    // Section 1 (Type): 1 func type (i32, i32) -> ()
    push_section(&mut out, 1, &[0x01, 0x60, 0x02, 0x7f, 0x7f, 0x00]);

    // Section 2 (Import): ("env", "memory") memory min=4 pages
    let mut import = vec![0x01];
    push_str(&mut import, "env");
    push_str(&mut import, "memory");
    import.extend_from_slice(&[0x02, 0x00, 0x04]);
    push_section(&mut out, 2, &import);

    // Section 3 (Function): 1 function using type 0
    push_section(&mut out, 3, &[0x01, 0x00]);

    // Section 7 (Export): "resize" -> func 0
    let mut export = vec![0x01];
    push_str(&mut export, "resize");
    export.extend_from_slice(&[0x00, 0x00]);
    push_section(&mut out, 7, &export);

    // Section 10 (Code): function 0 body
    // Locals: 0 = y (param first), 1 = end (param end), 2 = x, 3 = src_ptr, 4 = dst_ptr
    let mut body = Vec::new();
    body.extend_from_slice(&[0x01, 0x03, 0x7f]); // 3 extra i32 locals

    // if (first >=u end || end >u 48) return;
    body.extend_from_slice(&[0x20, 0x00, 0x20, 0x01, 0x4f]); // local.get 0; local.get 1; i32.ge_u
    body.extend_from_slice(&[0x20, 0x01, 0x41]);
    push_sleb128(&mut body, 48);
    body.push(0x4b); // i32.gt_u
    body.push(0x72); // i32.or
    body.extend_from_slice(&[0x04, 0x40, 0x0f, 0x0b]); // if; return; end

    // Outer loop over y (local 0)
    body.extend_from_slice(&[0x03, 0x40]); // loop
    body.extend_from_slice(&[0x41, 0x00, 0x21, 0x02]); // x = 0

    // Inner loop over x (local 2)
    body.extend_from_slice(&[0x03, 0x40]); // loop

    // src_ptr = 131072 + ((y << 8) + (x << 1)) * 3
    body.extend_from_slice(&[0x20, 0x00, 0x41, 0x08, 0x74]); // y << 8
    body.extend_from_slice(&[0x20, 0x02, 0x41, 0x01, 0x74]); // x << 1
    body.push(0x6a); // i32.add
    body.extend_from_slice(&[0x41, 0x03, 0x6c]); // * 3
    body.push(0x41);
    push_sleb128(&mut body, SRC_OFFSET as i32);
    body.extend_from_slice(&[0x6a, 0x21, 0x03]); // + 131072; local.set 3

    // dst_ptr = 196608 + ((y << 6) + x) * 3
    body.extend_from_slice(&[0x20, 0x00, 0x41, 0x06, 0x74]); // y << 6
    body.extend_from_slice(&[0x20, 0x02, 0x6a]); // + x
    body.extend_from_slice(&[0x41, 0x03, 0x6c]); // * 3
    body.push(0x41);
    push_sleb128(&mut body, DEST_OFFSET as i32);
    body.extend_from_slice(&[0x6a, 0x21, 0x04]); // + 196608; local.set 4

    // Copy R, G, B bytes: dst[c] = src[c]
    for c in 0u8..3 {
        body.extend_from_slice(&[0x20, 0x04, 0x20, 0x03, 0x2d, 0x00, c, 0x3a, 0x00, c]);
    }

    // x += 1; if (x <u 64) br 0
    body.extend_from_slice(&[0x20, 0x02, 0x41, 0x01, 0x6a, 0x22, 0x02, 0x41]);
    push_sleb128(&mut body, OUTPUT_WIDTH as i32);
    body.extend_from_slice(&[0x49, 0x0d, 0x00, 0x0b]); // i32.lt_u; br_if 0; end inner loop

    // y += 1; if (y <u end) br 0
    body.extend_from_slice(&[0x20, 0x00, 0x41, 0x01, 0x6a, 0x22, 0x00, 0x20, 0x01]);
    body.extend_from_slice(&[0x49, 0x0d, 0x00, 0x0b]); // i32.lt_u; br_if 0; end outer loop

    body.push(0x0b); // end function

    let mut code = vec![0x01];
    push_uleb128(&mut code, body.len() as u32);
    code.extend_from_slice(&body);
    push_section(&mut out, 10, &code);

    out
}

fn push_section(out: &mut Vec<u8>, id: u8, payload: &[u8]) {
    out.push(id);
    push_uleb128(out, payload.len() as u32);
    out.extend_from_slice(payload);
}

fn push_str(out: &mut Vec<u8>, s: &str) {
    push_uleb128(out, s.len() as u32);
    out.extend_from_slice(s.as_bytes());
}

fn push_uleb128(out: &mut Vec<u8>, mut val: u32) {
    loop {
        let mut byte = (val & 0x7f) as u8;
        val >>= 7;
        if val != 0 {
            byte |= 0x80;
        }
        out.push(byte);
        if val == 0 {
            break;
        }
    }
}

fn push_sleb128(out: &mut Vec<u8>, mut val: i32) {
    loop {
        let byte = (val & 0x7f) as u8;
        val >>= 7;
        let done = (val == 0 && (byte & 0x40) == 0) || (val == -1 && (byte & 0x40) != 0);
        out.push(if done { byte } else { byte | 0x80 });
        if done {
            break;
        }
    }
}
