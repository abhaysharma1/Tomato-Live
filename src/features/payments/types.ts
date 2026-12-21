export interface PaymentSucceededEvent {
  id: string;
  type: "payment.succeeded";
  data: {
    order_id: string;
    amount: number;
  };
}

export interface PaymentResult {
  orderId: string;
  paymentStatus: "SUCCEEDED" | "REFUND_PENDING";
}
