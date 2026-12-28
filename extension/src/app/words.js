import { language } from '../../../web/src/i18n.js';

// Texts of the parts that only the extension has. The app's own texts come from its own files.
const words = {
  en: {
    fullScreen: 'Open in full screen', site: 'For this website', fill: 'Fill', fillCode: 'Fill code',
    filled: 'Filled in on the page.', insert: 'Insert', inserted: 'The password was inserted on the page.',
    noFields: 'No fields to fill were found on this page.', otherSite: 'The open tab is not the website of this item.',
    heading: 'Browser extension', passkeys: 'Passkeys on websites',
    passkeysHelp: 'Use HirzPass to create passkeys and sign in to websites. You can always choose Windows or a security key.',
    copyCode: 'Copy the code after filling', copyCodeHelp: 'The verification code is ready to paste after a login is filled in.',
  },
  ar: {
    fullScreen: 'فتح في ملء الشاشة', site: 'لهذا الموقع', fill: 'تعبئة', fillCode: 'تعبئة الرمز',
    filled: 'تمت التعبئة في الصفحة.', insert: 'إدراج', inserted: 'أُدرجت كلمة المرور في الصفحة.',
    noFields: 'لم يُعثر على حقول قابلة للتعبئة في هذه الصفحة.', otherSite: 'الصفحة المفتوحة ليست موقع هذا العنصر.',
    heading: 'إضافة المتصفح', passkeys: 'مفاتيح المرور في المواقع',
    passkeysHelp: 'استخدم HirzPass لإنشاء مفاتيح المرور وتسجيل الدخول إلى المواقع. يمكنك دائمًا اختيار Windows أو مفتاح أمان.',
    copyCode: 'نسخ الرمز بعد التعبئة', copyCodeHelp: 'يكون رمز التحقق جاهزًا للصق بعد تعبئة بيانات الدخول.',
  },
};
export const word = key => words[language()][key];

/** Writes the texts again after the language changed. */
export function applyWords(root = document) {
  for (const element of root.querySelectorAll('[data-word]')) element.textContent = word(element.dataset.word);
  for (const element of root.querySelectorAll('[data-word-label]')) {
    element.title = word(element.dataset.wordLabel);
    element.setAttribute('aria-label', element.title);
  }
}
