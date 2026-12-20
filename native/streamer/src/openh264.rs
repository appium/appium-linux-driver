//! OpenH264, loaded from the host, as no encoder is shipped. The bindings are of 2.6, which only appends fields to the
//! structs of 2.3 to 2.5; of those, only the longer output layer matters (`get_layer_stride`).

use std::mem::{offset_of, size_of};
use std::ptr::null_mut;
use std::sync::Arc;

use openh264_sys2::{
    libloading::APILoader, videoFormatI420, videoFrameTypeIDR, ISVCEncoder, ISVCEncoderVtbl,
    SEncParamExt, SFrameBSInfo, SLayerBSInfo, SSourcePicture, CONSTANT_ID,
    ENCODER_OPTION_TRACE_LEVEL, RC_BITRATE_MODE, SCREEN_CONTENT_REAL_TIME, SM_SINGLE_SLICE,
    WELS_LOG_QUIET,
};

use crate::yuv::I420;

/// Names a library of the user's own, such as the one that Cisco provides
pub const LIBRARY_ENV: &str = "APPIUM_LINUX_OPENH264";
/// 2.6 and later, 2.3.1 to 2.5, and 2.3.0, whose API is that of 2.3.1
const LIBRARY_NAMES: &[&str] = &["libopenh264.so.8", "libopenh264.so.7", "libopenh264.so.6"];
/// The most that the encoder takes: the longer side and the shorter one
pub const MAX_LONG_SIDE: usize = 3840;
pub const MAX_SHORT_SIDE: usize = 2160;
/// The least side of a picture that the encoder takes
pub const MIN_SIDE: usize = 16;

pub struct Library {
    api: APILoader,
    pub version: (u32, u32, u32),
}

impl Library {
    /// Loads the library and makes sure that it can make an encoder, which a stand-in without a codec cannot.
    ///
    /// @throws A message that says what to install if there is no usable library
    pub fn load() -> Result<Arc<Self>, String> {
        let names: Vec<String> = match std::env::var(LIBRARY_ENV) {
            Ok(path) if !path.is_empty() => vec![path],
            _ => LIBRARY_NAMES.iter().map(|&n| n.to_owned()).collect(),
        };
        // SAFETY: the library is OpenH264 by its name, or the one that the user points at; its version is checked below
        let api = names
            .iter()
            .find_map(|name| unsafe { APILoader::new(name) }.ok())
            .ok_or_else(|| {
                format!(
                    "OpenH264 is not installed (none of {} loads); install it or name it with {LIBRARY_ENV}",
                    names.join(", ")
                )
            })?;
        if api.WelsGetCodecVersion.is_err()
            || api.WelsCreateSVCEncoder.is_err()
            || api.WelsDestroySVCEncoder.is_err()
        {
            return Err("the library is not OpenH264".into());
        }
        // SAFETY: the symbol has been found
        let v = unsafe { api.WelsGetCodecVersion() };
        let version = (v.uMajor, v.uMinor, v.uRevision);
        if v.uMajor != 2 || !(3..=7).contains(&v.uMinor) {
            return Err(format!(
                "OpenH264 {}.{}.{} is not supported; 2.3 to 2.7 are",
                v.uMajor, v.uMinor, v.uRevision
            ));
        }
        let library = Arc::new(Self { api, version });
        drop(RawEncoder::new(&library)?);
        Ok(library)
    }

    /// @returns The name and version of the encoder, for the client
    pub fn describe(&self) -> String {
        let (major, minor, revision) = self.version;
        format!("OpenH264 {major}.{minor}.{revision}")
    }

    /// @returns The bytes from one layer of the output to the next
    fn get_layer_stride(&self) -> usize {
        if self.version.1 >= 6 {
            size_of::<SLayerBSInfo>()
        } else {
            // Without the PSNR values that 2.6 added at the end
            offset_of!(SLayerBSInfo, rPsnr).next_multiple_of(align_of::<SLayerBSInfo>())
        }
    }
}

/// An encoder of the library, destroyed with it
struct RawEncoder {
    library: Arc<Library>,
    handle: *mut ISVCEncoder,
}

// SAFETY: an OpenH264 encoder has no thread affinity, and one owner uses it
unsafe impl Send for RawEncoder {}

impl RawEncoder {
    fn new(library: &Arc<Library>) -> Result<Self, String> {
        let mut handle: *mut ISVCEncoder = null_mut();
        // SAFETY: the symbol has been found, and `handle` takes the pointer
        let result = unsafe { library.api.WelsCreateSVCEncoder(&mut handle) };
        if result != 0 || handle.is_null() {
            return Err(format!("{} cannot make an encoder", library.describe()));
        }
        Ok(Self {
            library: library.clone(),
            handle,
        })
    }

    fn get_vtable(&self) -> &ISVCEncoderVtbl {
        // SAFETY: the handle of a created encoder points to a pointer to its table of functions
        unsafe { &**self.handle }
    }
}

impl Drop for RawEncoder {
    fn drop(&mut self) {
        let uninitialize = self.get_vtable().Uninitialize;
        // SAFETY: the handle is used for the last time
        unsafe {
            if let Some(uninitialize) = uninitialize {
                uninitialize(self.handle);
            }
            self.library.api.WelsDestroySVCEncoder(self.handle);
        }
    }
}

/// What an encoder is made for
#[derive(Clone, Copy)]
pub struct Settings {
    pub width: usize,
    pub height: usize,
    pub fps: u32,
    /// Bits per second
    pub bitrate: u32,
}

/// A picture as the encoder made it: Annex-B, with the parameter sets in front of every keyframe
pub struct Encoded {
    pub data: Vec<u8>,
    pub key: bool,
}

/// The seconds of pictures after which a keyframe comes without being asked for
const KEYFRAME_SECONDS: u32 = 10;

pub struct Encoder {
    raw: RawEncoder,
    settings: Settings,
    info: Box<SFrameBSInfo>,
}

// SAFETY: the pointers of `info` point into the encoder, which moves with it
unsafe impl Send for Encoder {}

impl Encoder {
    pub fn new(library: &Arc<Library>, settings: Settings) -> Result<Self, String> {
        let raw = RawEncoder::new(library)?;
        let vtable = raw.get_vtable();
        let missing = || "the encoder lacks a function".to_owned();
        let defaults = vtable.GetDefaultParams.ok_or_else(missing)?;
        let initialize = vtable.InitializeExt.ok_or_else(missing)?;
        let set_option = vtable.SetOption.ok_or_else(missing)?;

        let mut params = SEncParamExt::default();
        // SAFETY: the struct is at least as large as the one of the library
        if unsafe { defaults(raw.handle, &mut params) } != 0 {
            return Err("cannot read the default parameters of the encoder".into());
        }
        fill_params(&mut params, settings);
        let mut log_level = WELS_LOG_QUIET;
        // SAFETY: the option takes an int, and the parameters are complete
        unsafe {
            set_option(
                raw.handle,
                ENCODER_OPTION_TRACE_LEVEL,
                (&raw mut log_level).cast(),
            );
            if initialize(raw.handle, &params) != 0 {
                return Err(format!(
                    "the encoder does not take {}x{} at {} fps and {} bit/s",
                    settings.width, settings.height, settings.fps, settings.bitrate
                ));
            }
        }
        Ok(Self {
            raw,
            settings,
            info: Box::default(),
        })
    }

    pub fn get_size(&self) -> (usize, usize) {
        (self.settings.width, self.settings.height)
    }

    /// @param picture - Of the size that the encoder was made for
    /// @param ts_ms - Milliseconds since the stream started
    /// @param key - Whether the picture is to be a keyframe
    /// @returns The coded picture; None if the encoder skipped it
    pub fn encode(
        &mut self,
        picture: &I420,
        ts_ms: i64,
        key: bool,
    ) -> Result<Option<Encoded>, String> {
        let (width, height) = self.get_size();
        if (picture.width, picture.height) != (width, height) {
            return Err("the picture does not have the size of the encoder".into());
        }
        let missing = || "the encoder lacks a function".to_owned();
        let encode = self.raw.get_vtable().EncodeFrame.ok_or_else(missing)?;
        let force_key = self.raw.get_vtable().ForceIntraFrame.ok_or_else(missing)?;
        let source = SSourcePicture {
            iColorFormat: videoFormatI420,
            iPicWidth: width as i32,
            iPicHeight: height as i32,
            iStride: [width as i32, (width / 2) as i32, (width / 2) as i32, 0],
            // The encoder only reads the planes
            pData: [
                picture.y.as_ptr().cast_mut(),
                picture.u.as_ptr().cast_mut(),
                picture.v.as_ptr().cast_mut(),
                null_mut(),
            ],
            uiTimeStamp: ts_ms,
            ..Default::default()
        };
        // SAFETY: the planes have the sizes that the picture and the strides say, and `info` holds the output
        unsafe {
            if key {
                force_key(self.raw.handle, true);
            }
            if encode(self.raw.handle, &source, &mut *self.info) != 0 {
                return Err("cannot encode the picture".into());
            }
            Ok(read_output(&self.info, self.raw.library.get_layer_stride()))
        }
    }
}

fn fill_params(params: &mut SEncParamExt, settings: Settings) {
    let Settings {
        width,
        height,
        fps,
        bitrate,
    } = settings;
    let bitrate = i32::try_from(bitrate).unwrap_or(i32::MAX);
    params.iUsageType = SCREEN_CONTENT_REAL_TIME;
    params.iPicWidth = width as i32;
    params.iPicHeight = height as i32;
    params.fMaxFrameRate = fps as f32;
    params.iTargetBitrate = bitrate;
    params.iRCMode = RC_BITRATE_MODE;
    // The only way it holds the bitrate; the pipeline repeats a skipped picture once no newer one comes
    params.bEnableFrameSkip = true;
    // Screen content takes neither
    params.bEnableAdaptiveQuant = false;
    params.bEnableBackgroundDetection = false;
    params.uiIntraPeriod = fps.saturating_mul(KEYFRAME_SECONDS);
    params.eSpsPpsIdStrategy = CONSTANT_ID;
    params.iSpatialLayerNum = 1;
    params.iTemporalLayerNum = 1;
    let layer = &mut params.sSpatialLayers[0];
    layer.iVideoWidth = width as i32;
    layer.iVideoHeight = height as i32;
    layer.fFrameRate = fps as f32;
    layer.iSpatialBitrate = bitrate;
    layer.sSliceArgument.uiSliceMode = SM_SINGLE_SLICE;
    layer.sSliceArgument.uiSliceNum = 1;
    // BT.709, limited range: what `yuv.rs` makes
    layer.bVideoSignalTypePresent = true;
    layer.bColorDescriptionPresent = true;
    layer.bFullRange = false;
    layer.uiColorPrimaries = 1;
    layer.uiTransferCharacteristics = 1;
    layer.uiColorMatrix = 1;
}

/// Joins the NAL units of all layers, which have their start codes.
///
/// # Safety
/// `info` is what the encoder filled, with layers `stride` bytes apart
unsafe fn read_output(info: &SFrameBSInfo, stride: usize) -> Option<Encoded> {
    let mut data = Vec::new();
    let mut key = false;
    let layers = info.sLayerInfo.as_ptr().cast::<u8>();
    for index in 0..(info.iLayerNum.max(0) as usize).min(info.sLayerInfo.len()) {
        // SAFETY: the layer is within the array, and the fields that are read are in every version
        unsafe {
            let layer = layers.add(index * stride).cast::<SLayerBSInfo>();
            key |= (&raw const (*layer).eFrameType).read() == videoFrameTypeIDR;
            let count = (&raw const (*layer).iNalCount).read().max(0) as usize;
            let lengths = (&raw const (*layer).pNalLengthInByte).read();
            let buffer = (&raw const (*layer).pBsBuf).read();
            if count == 0 || lengths.is_null() || buffer.is_null() {
                continue;
            }
            let total: usize = std::slice::from_raw_parts(lengths, count)
                .iter()
                .map(|&n| n.max(0) as usize)
                .sum();
            data.extend_from_slice(std::slice::from_raw_parts(buffer, total));
        }
    }
    (!data.is_empty()).then_some(Encoded { data, key })
}
