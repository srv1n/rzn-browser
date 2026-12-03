//! Standard base64 decoding for screenshot data URLs (no dependency for 40 lines).

pub(crate) fn decode_standard(value: &str) -> anyhow::Result<Vec<u8>> {
    let clean = value
        .bytes()
        .filter(|byte| !byte.is_ascii_whitespace())
        .collect::<Vec<_>>();
    if clean.is_empty() || clean.len() % 4 != 0 {
        anyhow::bail!("invalid base64 length");
    }

    let mut out = Vec::with_capacity((clean.len() / 4) * 3);
    for (chunk_index, chunk) in clean.chunks(4).enumerate() {
        let last_chunk = chunk_index == (clean.len() / 4) - 1;
        let pad2 = chunk[2] == b'=';
        let pad3 = chunk[3] == b'=';
        if (pad2 || pad3) && !last_chunk {
            anyhow::bail!("base64 padding before final chunk");
        }
        if pad2 && !pad3 {
            anyhow::bail!("invalid base64 padding");
        }

        let a = base64_value(chunk[0])?;
        let b = base64_value(chunk[1])?;
        let c = if pad2 { 0 } else { base64_value(chunk[2])? };
        let d = if pad3 { 0 } else { base64_value(chunk[3])? };
        out.push((a << 2) | (b >> 4));
        if !pad2 {
            out.push((b << 4) | (c >> 2));
        }
        if !pad3 {
            out.push((c << 6) | d);
        }
    }
    Ok(out)
}

fn base64_value(byte: u8) -> anyhow::Result<u8> {
    match byte {
        b'A'..=b'Z' => Ok(byte - b'A'),
        b'a'..=b'z' => Ok(byte - b'a' + 26),
        b'0'..=b'9' => Ok(byte - b'0' + 52),
        b'+' => Ok(62),
        b'/' => Ok(63),
        _ => anyhow::bail!("invalid base64 byte"),
    }
}
