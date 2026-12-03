public with sharing class OrderService {
  public static Integer countNotes(Id orderId) {
    return [SELECT COUNT() FROM Order_Note__c WHERE Order__c = :orderId];
  }
}
