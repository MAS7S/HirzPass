use std::sync::Mutex;
use windows::{
    Security::Credentials::UI::{
        UserConsentVerificationResult, UserConsentVerifier, UserConsentVerifierAvailability,
    },
    Win32::{
        Foundation::HWND,
        System::WinRT::{
            IUserConsentVerifierInterop, RO_INIT_MULTITHREADED, RoInitialize, RoUninitialize,
        },
    },
    core::{HSTRING, factory},
};
use windows_future::IAsyncOperation;

struct Apartment;

impl Apartment {
    fn initialize() -> Result<Self, &'static str> {
        // Each blocking worker initializes and releases its own WinRT apartment.
        unsafe { RoInitialize(RO_INIT_MULTITHREADED) }.map_err(|_| "passkey.windowsUnavailable")?;
        Ok(Self)
    }
}

impl Drop for Apartment {
    fn drop(&mut self) {
        unsafe { RoUninitialize() };
    }
}

pub fn verify(hwnd: isize, arabic: bool) -> Result<(), &'static str> {
    static PROMPT: Mutex<()> = Mutex::new(());
    let _prompt = PROMPT.try_lock().map_err(|_| "passkey.windowsBusy")?;
    let _apartment = Apartment::initialize()?;
    let availability = UserConsentVerifier::CheckAvailabilityAsync()
        .and_then(|operation| operation.join())
        .map_err(|_| "passkey.windowsUnavailable")?;
    if availability != UserConsentVerifierAvailability::Available {
        return Err("passkey.windowsUnavailable");
    }
    let verifier = factory::<UserConsentVerifier, IUserConsentVerifierInterop>()
        .map_err(|_| "passkey.windowsUnavailable")?;
    let message = HSTRING::from(if arabic {
        "تحقّق من هويتك لفتح خزنة HirzPass"
    } else {
        "Verify your identity for your HirzPass vault"
    });
    // The HWND is the invoking application's native window, not a web origin.
    let operation: IAsyncOperation<UserConsentVerificationResult> =
        unsafe { verifier.RequestVerificationForWindowAsync(HWND(hwnd as *mut _), &message) }
            .map_err(|_| "passkey.windowsUnavailable")?;
    match operation.join().map_err(|_| "passkey.failed")? {
        UserConsentVerificationResult::Verified => Ok(()),
        UserConsentVerificationResult::Canceled => Err("passkey.windowsCanceled"),
        UserConsentVerificationResult::DeviceBusy => Err("passkey.windowsBusy"),
        _ => Err("passkey.failed"),
    }
}
