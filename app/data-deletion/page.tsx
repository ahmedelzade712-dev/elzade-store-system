import type { Metadata } from "next";
import { adoraContact, PublicLegalPage } from "../components/PublicLegalPage";

export const metadata: Metadata = {
  title: "User Data Deletion Instructions | تعليمات حذف بيانات المستخدم",
  description: "How to ask Adora to access or delete personal information handled by Elzade Sale Agent.",
};

export default function DataDeletionPage() {
  return <PublicLegalPage
    arabic={<>
      <h1>تعليمات حذف بيانات المستخدم</h1>
      <p>لطلب حذف معلوماتك الشخصية التي يعالجها تطبيق Elzade Sale Agent لصالح Adora، أرسل رسالة خاصة إلى المتجر.</p>
      <h2>كيف ترسل الطلب؟</h2>
      <ol className="list-decimal space-y-2 ps-6">
        <li>راسل <a href={adoraContact.messenger}>صفحة Adora على Facebook عبر Messenger</a> أو <a href={adoraContact.instagram}>حساب Adora على Instagram (<bdi>@adora.ly</bdi>)</a>. استخدم الحساب الذي تواصلت منه مع المتجر إن أمكن.</li>
        <li>اكتب «طلب حذف بيانات» أو «طلب الوصول إلى بياناتي». حدّد المعلومات التي يخصها الطلب، وأضف مرجع الطلب أو تاريخه التقريبي إن كان متاحًا.</li>
        <li>قد يطلب فريق Adora معلومات إضافية محدودة للتحقق من صلتك بالمحادثة أو الطلب. تجنّب إرسال كلمات المرور أو رموز التحقق أو بيانات البطاقات أو المستندات الحساسة مع الطلب الأول.</li>
      </ol>
      <h2>ما الذي يشمله الطلب؟</h2>
      <p>يراجع فريق Adora المعلومات التي يحتفظ بها المتجر ويبيّن لك نتيجة الطلب وما إذا كانت بعض السجلات ما زالت لازمة لطلب مفتوح أو للتسليم أو المحاسبة أو معالجة نزاع. لإدارة الرسائل والبيانات التي يحتفظ بها Facebook أو Instagram، استخدم إعدادات حسابك لدى Meta.</p>
      <p>لمعرفة كيف نعالج المعلومات، راجع <a href="/privacy">سياسة الخصوصية</a>.</p>
    </>}
    english={<>
      <h2 className="text-3xl">User Data Deletion Instructions</h2>
      <p>To request deletion of personal information handled by Elzade Sale Agent for Adora, send the store a private message.</p>
      <h2>How to submit a request</h2>
      <ol className="list-decimal space-y-2 ps-6">
        <li>Contact <a href={adoraContact.messenger}>Adora’s Facebook Page through Messenger</a> or <a href={adoraContact.instagram}>Adora on Instagram (@adora.ly)</a>. If possible, use the account you originally used to contact the store.</li>
        <li>Write “Data deletion request” or “Data access request.” Tell us which information your request concerns. If available, include an order reference or approximate date.</li>
        <li>Adora may ask for limited additional information to confirm that the conversation or order is yours. Keep passwords, verification codes, payment card details, and sensitive documents out of your initial request.</li>
      </ol>
      <h2>What the request covers</h2>
      <p>Adora reviews the information the store holds and explains the outcome, including whether any records are still needed for an open order, delivery, accounting, or a dispute. Use your Meta account settings to manage messages and data held by Facebook or Instagram.</p>
      <p>For details on how information is handled, see the <a href="/privacy">Privacy Policy</a>.</p>
    </>}
  />;
}
