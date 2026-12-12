// Field lists for the Batch builder. Required flags follow the Intuit docs
// (https://developer.intuit.com/app/developer/qbo/docs/api/accounting/all-entities/<entity>).
export type FieldKind = "text" | "number" | "bool" | "ref" | "email" | "phone" | "json"

export interface BatchField {
  name: string
  kind: FieldKind
  required?: boolean
  hint?: string
}

export interface EntitySchema {
  fields: BatchField[]
  lineFields?: BatchField[]
}

const common: BatchField[] = [
  { name: "TxnDate", kind: "text", hint: "YYYY-MM-DD", required: true },
  { name: "DueDate", kind: "text", hint: "YYYY-MM-DD" },
  { name: "DocNumber", kind: "text" },
  { name: "PrivateNote", kind: "text" },
  { name: "CurrencyRef", kind: "ref", hint: "Currency code, e.g. USD (required if multicurrency is on)" },
  { name: "DepartmentRef", kind: "ref", hint: "Department Id" },
  { name: "SalesTermRef", kind: "ref", hint: "Term Id" },
  { name: "ExchangeRate", kind: "number" },
]

const contact: BatchField[] = [
  { name: "Title", kind: "text" },
  { name: "GivenName", kind: "text" },
  { name: "MiddleName", kind: "text" },
  { name: "FamilyName", kind: "text" },
  { name: "Suffix", kind: "text" },
  { name: "CompanyName", kind: "text" },
  { name: "PrimaryEmailAddr", kind: "email", hint: "Email address" },
  { name: "PrimaryPhone", kind: "phone", hint: "Phone number" },
  { name: "Mobile", kind: "phone" },
  { name: "Fax", kind: "phone" },
  { name: "PrintOnCheckName", kind: "text" },
  { name: "Active", kind: "bool", hint: "TRUE / FALSE" },
  { name: "BillAddr", kind: "json", hint: 'JSON, e.g. {"Line1":"1 Main St","City":"Austin"}' },
]

export const BATCH_SCHEMAS: Record<string, EntitySchema> = {
  Bill: {
    fields: [
      { name: "VendorRef", kind: "ref", required: true, hint: "Vendor Id" },
      { name: "APAccountRef", kind: "ref", hint: "Accounts Payable account Id" },
      ...common,
    ],
    lineFields: [
      { name: "Line.UnitPrice", kind: "number" },
      { name: "Line.Qty", kind: "number" },
      { name: "Line.Amount", kind: "number", required: true },
      { name: "Line.Description", kind: "text" },
      { name: "Line.AccountRef", kind: "ref", required: true, hint: "Expense account Id" },
      { name: "Line.CustomerRef", kind: "ref", hint: "Customer Id — required when the account is Accounts Receivable" },
    ],
  },
  Purchase: {
    fields: [
      { name: "PaymentType", kind: "text", required: true, hint: "Cash, Check or CreditCard" },
      { name: "AccountRef", kind: "ref", required: true, hint: "Bank or credit card account paid from" },
      { name: "EntityRef", kind: "ref", hint: "Payee (vendor) Id" },
      { name: "TxnDate", kind: "text", hint: "YYYY-MM-DD", required: true },
      { name: "DocNumber", kind: "text" },
      { name: "PrivateNote", kind: "text" },
      { name: "PaymentMethodRef", kind: "ref", hint: "Payment method Id" },
      { name: "CurrencyRef", kind: "ref", hint: "Currency code, e.g. USD (required if multicurrency is on)" },
      { name: "DepartmentRef", kind: "ref", hint: "Department Id" },
      { name: "ExchangeRate", kind: "number" },
    ],
    lineFields: [
      { name: "Line.UnitPrice", kind: "number" },
      { name: "Line.Qty", kind: "number" },
      { name: "Line.Amount", kind: "number", required: true },
      { name: "Line.Description", kind: "text" },
      { name: "Line.AccountRef", kind: "ref", required: true, hint: "Expense account Id" },
      { name: "Line.CustomerRef", kind: "ref", hint: "Customer Id — required when the account is Accounts Receivable" },
    ],
  },
  Deposit: {
    fields: [
      { name: "DepositToAccountRef", kind: "ref", required: true, hint: "Bank account the money is deposited into" },
      { name: "TxnDate", kind: "text", hint: "YYYY-MM-DD", required: true },
      { name: "PrivateNote", kind: "text" },
      { name: "CurrencyRef", kind: "ref", hint: "Currency code, e.g. USD (required if multicurrency is on)" },
      { name: "DepartmentRef", kind: "ref", hint: "Department Id" },
      { name: "ExchangeRate", kind: "number" },
    ],
    lineFields: [
      { name: "Line.Amount", kind: "number", required: true },
      { name: "Line.AccountRef", kind: "ref", required: true, hint: "Account the line comes from, such as an income account" },
      { name: "Line.EntityRef", kind: "ref", hint: "Customer Id, when the line is for a customer" },
      { name: "Line.Description", kind: "text" },
      { name: "Line.PaymentMethodRef", kind: "ref", hint: "Payment method Id" },
      { name: "Line.CheckNum", kind: "text" },
    ],
  },
  Payment: {
    fields: [
      { name: "CustomerRef", kind: "ref", required: true, hint: "Customer Id" },
      { name: "TotalAmt", kind: "number", required: true, hint: "Payment amount. Leave an amount above the lines unapplied" },
      { name: "TxnDate", kind: "text", hint: "YYYY-MM-DD", required: true },
      { name: "DepositToAccountRef", kind: "ref", hint: "Bank account or Undeposited Funds. Blank uses the QuickBooks default" },
      { name: "PaymentMethodRef", kind: "ref", hint: "Payment method Id" },
      { name: "PaymentRefNum", kind: "text", hint: "Check or reference number" },
      { name: "PrivateNote", kind: "text" },
      { name: "CurrencyRef", kind: "ref", hint: "Currency code, e.g. USD (required if multicurrency is on)" },
    ],
    lineFields: [
      { name: "Line.Amount", kind: "number", hint: "Amount of this payment applied to the transaction" },
      { name: "Line.TxnId", kind: "text", hint: "Invoice or credit memo Id this line pays" },
      { name: "Line.TxnType", kind: "text", hint: "Invoice or CreditMemo. Blank means Invoice" },
    ],
  },
  Invoice: {
    fields: [
      { name: "CustomerRef", kind: "ref", required: true, hint: "Customer Id" },
      { name: "ShipDate", kind: "text", hint: "YYYY-MM-DD" },
      { name: "TrackingNum", kind: "text" },
      { name: "BillEmail", kind: "email" },
      ...common,
    ],
    lineFields: [
      { name: "Line.UnitPrice", kind: "number" },
      { name: "Line.Qty", kind: "number" },
      { name: "Line.Amount", kind: "number", required: true },
      { name: "Line.Description", kind: "text" },
      { name: "Line.ItemRef", kind: "ref", required: true, hint: "Item Id" },
    ],
  },
  Customer: {
    fields: [
      { name: "DisplayName", kind: "text", required: true, hint: "Must be unique" },
      ...contact,
      { name: "Taxable", kind: "bool" },
      { name: "Notes", kind: "text" },
      { name: "ParentRef", kind: "ref", hint: "Parent customer Id" },
      { name: "PaymentMethodRef", kind: "ref" },
    ],
  },
  Vendor: {
    fields: [
      { name: "DisplayName", kind: "text", required: true, hint: "Must be unique" },
      ...contact,
      { name: "AcctNum", kind: "text" },
      { name: "TaxIdentifier", kind: "text" },
      { name: "TermRef", kind: "ref", hint: "Term Id" },
    ],
  },
}
