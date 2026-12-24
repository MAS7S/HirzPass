use std::sync::{Mutex, MutexGuard, TryLockError};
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

fn acquire_prompt_guard(mutex: &Mutex<()>) -> Result<MutexGuard<'_, ()>, &'static str> {
    match mutex.try_lock() {
        Ok(guard) => Ok(guard),
        Err(TryLockError::Poisoned(poisoned)) => Ok(poisoned.into_inner()),
        Err(TryLockError::WouldBlock) => Err("passkey.windowsBusy"),
    }
}

pub fn is_available() -> bool {
    let Ok(_apartment) = Apartment::initialize() else {
        return false;
    };
    UserConsentVerifier::CheckAvailabilityAsync()
        .and_then(|operation| operation.join())
        .map(|availability| availability == UserConsentVerifierAvailability::Available)
        .unwrap_or(false)
}

pub fn verify(hwnd: isize, arabic: bool) -> Result<(), &'static str> {
    static PROMPT: Mutex<()> = Mutex::new(());
    let _prompt = acquire_prompt_guard(&PROMPT)?;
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
    outcome(operation.join().map_err(|_| "passkey.failed")?)
}

fn outcome(result: UserConsentVerificationResult) -> Result<(), &'static str> {
    match result {
        UserConsentVerificationResult::Verified => Ok(()),
        UserConsentVerificationResult::Canceled => Err("passkey.windowsCanceled"),
        UserConsentVerificationResult::DeviceBusy => Err("passkey.windowsBusy"),
        // Windows has its own limit. The next request is refused until Windows allows it again.
        UserConsentVerificationResult::RetriesExhausted => Err("passkey.lockout"),
        _ => Err("passkey.failed"),
    }
}

#[cfg(test)]
mod tests {
    use super::{UserConsentVerificationResult, acquire_prompt_guard, outcome};
    use std::sync::{Arc, Mutex};

    #[test]
    fn each_way_the_prompt_ends_has_its_own_result() {
        assert_eq!(outcome(UserConsentVerificationResult::Verified), Ok(()));
        for (result, code) in [
            (UserConsentVerificationResult::Canceled, "passkey.windowsCanceled"),
            (UserConsentVerificationResult::DeviceBusy, "passkey.windowsBusy"),
            (UserConsentVerificationResult::RetriesExhausted, "passkey.lockout"),
            (UserConsentVerificationResult::DeviceNotPresent, "passkey.failed"),
        ] {
            assert_eq!(outcome(result), Err(code));
        }
    }

    #[test]
    fn prompt_mutex_returns_busy_when_held_and_recovers_when_poisoned() {
        let mutex = Arc::new(Mutex::new(()));
        {
            let _guard = acquire_prompt_guard(&mutex).unwrap();
            assert_eq!(acquire_prompt_guard(&mutex).unwrap_err(), "passkey.windowsBusy");
        }

        let poisoned = Arc::clone(&mutex);
        let _ = std::thread::spawn(move || {
            let _guard = poisoned.lock().unwrap();
            panic!("simulated prompt panic");
        })
        .join();

        assert!(mutex.is_poisoned());
        assert!(acquire_prompt_guard(&mutex).is_ok());
    }
}
