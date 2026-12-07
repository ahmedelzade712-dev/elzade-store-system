import type { Metadata } from "next";
import { PublicLegalPage } from "../components/PublicLegalPage";

export const metadata: Metadata = {
  title: "Privacy Policy | سياسة الخصوصية",
  description: "How Elzade Sale Agent handles information for Adora orders and how to request access or deletion.",
};

export default function PrivacyPage() {
  return <PublicLegalPage
    arabic={<>
      <h1>سياسة الخصوصية</h1>
      <p>يوضح هذا الإشعار كيف يعالج تطبيق Elzade Sale Agent المعلومات لمساعدة متجر Adora في إدارة الطلبات الواردة عبر قنوات Meta.</p>
      <h2>الرسائل وبيانات الطلب</h2>
      <p>عند استخدام Messenger، قد يقرأ التطبيق الرسالة الصادرة ذات الصلة بطلب البيع ورسائل مرتبطة بها في المحادثة نفسها. وقد يرجع إلى رسائل سابقة في المحادثة عند نقص بيانات الاتصال أو التسليم. يستخدم التطبيق المعلومات اللازمة لتسجيل الطلب ومتابعته، مثل الاسم الظاهر وأرقام الهاتف وعنوان التسليم، والأصناف والكميات والمبالغ وحالة الدفع والتوصيل، ومعرّفات الأحداث اللازمة لربط الطلب ومنع التكرار.</p>
      <p>يقتصر تكامل Instagram الحالي على التحقق من وصول الأحداث باستخدام بيانات تشخيصية، مثل نوع الحدث واتجاه الرسالة ووجود الحقول. لا تسجل هذه البيانات التشخيصية نص الرسائل أو أسماء الزبائن أو أرقام هواتفهم أو معرّفاتهم، ولا ينشئ التطبيق طلبات أو يرسل ردودًا من أحداث Instagram.</p>
      <p>تخطط Adora لدعم معالجة الطلبات عبر Instagram مستقبلًا. إذا فُعّلت هذه الميزة، فقد يستخدم التطبيق رسائل البيع الصادرة والمعلومات المرتبطة بها في المحادثة لتسجيل الطلبات وتجهيزها وتسليمها، كما هو موضح أعلاه لخدمة Messenger. هذه الميزة غير مفعّلة حاليًا.</p>
      <h2>الاستخدام والمشاركة</h2>
      <p>تستخدم Adora بيانات الطلب للتجهيز والتسليم وتسجيل المدفوعات ومعالجة مشكلات الطلب. عند الشحن، قد نشارك مع شركة المعيار أو مندوب التوصيل المحلي بيانات مثل اسم المستلم ورقم هاتفه وعنوانه ومرجع الطلب والمبلغ المطلوب تحصيله، حسب طريقة التسليم. قد تتضمن التنبيهات الخاصة بفريق العمل عبر Telegram اسم الزبون ومرجع الطلب وبعض تفاصيله للمساعدة في معالجة مشكلة.</p>
      <h2>التخزين والحماية والاحتفاظ</h2>
      <p>تُحفظ سجلات الطلبات والبيانات المرتبطة بها في نظام Adora المستضاف. وتُحفظ المحادثات الأصلية لدى Meta وفق سياساتها. يستخدم النظام اتصالات مشفّرة ويتحقق من مصدر إشعارات Meta، ويقتصر الوصول إلى سجلات العمل على المستخدمين المخوّلين. قد تبقى بعض السجلات لازمة لاستكمال الطلب أو للتسليم أو المحاسبة أو معالجة النزاعات. تعتمد مدة الاحتفاظ على نوع السجل والغرض منه.</p>
      <h2>الوصول إلى بياناتك أو طلب حذفها</h2>
      <p>راسل Adora عبر القنوات المذكورة في <a href="/data-deletion">تعليمات حذف بيانات المستخدم</a> لطلب الوصول إلى معلوماتك الشخصية أو حذفها. قد نطلب معلومات محدودة للتحقق من صلتك بالمحادثة أو الطلب.</p>
    </>}
    english={<>
      <h2 className="text-3xl">Privacy Policy</h2>
      <p>This notice explains how Elzade Sale Agent handles information to help Adora manage orders from Meta messaging channels.</p>
      <h2>Messages and order information</h2>
      <p>On Messenger, the app may read the outgoing sale message and relevant messages in the same conversation. It may look at earlier messages in that conversation when contact or delivery information is missing. The app uses information needed to record and manage orders, including the display name, phone numbers, delivery address, items, quantities, amounts, payment and delivery status, and event identifiers used to link orders and prevent duplicates.</p>
      <p>The Instagram integration currently checks event delivery using diagnostic information such as the event type, message direction, and whether certain fields are present. These diagnostics exclude message text, customer names, phone numbers, and identifiers. The app creates no orders and sends no replies from Instagram events.</p>
      <p>Adora plans to support Instagram order processing in the future. If that feature is enabled, the app may use outgoing sale messages and relevant information from the same conversation to record, prepare, and deliver orders, as described above for Messenger. This feature is currently disabled.</p>
      <h2>Use and sharing</h2>
      <p>Adora uses order information to prepare and deliver orders, record payments, and resolve order issues. For delivery, we may share the recipient’s name, phone number, address, order reference, and amount to collect with Mayar or a local courier, depending on the delivery method. Private staff alerts through Telegram may include a customer name, order reference, and limited order details to help resolve an issue.</p>
      <h2>Storage, security, and retention</h2>
      <p>Order records and related information are stored in Adora’s hosted order system. Meta holds the original conversations under its own policies. The system uses encrypted connections, verifies the source of notifications from Meta, and restricts access to business records to authorized users. Some records may still be needed for an open order, delivery, accounting, or disputes. Retention depends on the type and purpose of each record.</p>
      <h2>Access or deletion requests</h2>
      <p>To request access to or deletion of your personal information, contact Adora using the channels in the <a href="/data-deletion">User Data Deletion Instructions</a>. We may ask for limited information to verify that the conversation or order is yours.</p>
    </>}
  />;
}
