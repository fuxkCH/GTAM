using System;
using System.Threading;
using System.Windows.Automation;
public sealed class UiSignal : IDisposable {
  readonly AutoResetEvent changed=new AutoResetEvent(false);
  readonly AutomationElement root;
  readonly StructureChangedEventHandler structure;
  readonly AutomationPropertyChangedEventHandler property;
  readonly AutomationEventHandler text;
  public UiSignal(AutomationElement root) {
    this.root=root;structure=(s,e)=>changed.Set();property=(s,e)=>changed.Set();text=(s,e)=>changed.Set();
    Automation.AddStructureChangedEventHandler(root,TreeScope.Subtree,structure);
    Automation.AddAutomationPropertyChangedEventHandler(root,TreeScope.Subtree,property,AutomationElement.NameProperty,AutomationElement.IsEnabledProperty,AutomationElement.ControlTypeProperty,ValuePattern.ValueProperty);
    Automation.AddAutomationEventHandler(TextPattern.TextChangedEvent,root,TreeScope.Subtree,text);
  }
  public bool Wait(int milliseconds) {return changed.WaitOne(milliseconds);}
  public void Dispose() {
    Automation.RemoveStructureChangedEventHandler(root,structure);
    Automation.RemoveAutomationPropertyChangedEventHandler(root,property);
    Automation.RemoveAutomationEventHandler(TextPattern.TextChangedEvent,root,text);
    changed.Dispose();
  }
}
