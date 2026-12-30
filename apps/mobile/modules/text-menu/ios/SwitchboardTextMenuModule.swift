import ExpoModulesCore
import ObjectiveC
import UIKit
import os

private let log = Logger(subsystem: "app.switchboard.mobile", category: "text-menu")

/// Adds Quote and Whole message to the phone's own text menu in a chat message.
/// The message's text view (`RNUITextView`) is its own UITextView delegate and
/// has no menu method, so one is added to that class before any view exists.
public final class SwitchboardTextMenuModule: Module {
  private static weak var current: SwitchboardTextMenuModule?
  private static weak var selected: UITextView?

  private static let installed: Bool = {
    let selector = NSSelectorFromString("textView:editMenuForTextInRange:suggestedActions:")
    let menu: @convention(block) (AnyObject, UITextView, NSRange, [UIMenuElement]) -> UIMenu? = {
      _, textView, range, suggested in
      guard range.length > 0, let text = textView.text,
            NSMaxRange(range) <= (text as NSString).length else {
        return UIMenu(children: suggested)
      }
      // One selection at a time: the app gives an action to the message selected last.
      if selected !== textView { selected?.selectedTextRange = nil }
      selected = textView
      let words = (text as NSString).substring(with: range)
      let action = { (title: String, name: String) in
        UIAction(title: title) { [weak textView] _ in
          textView?.selectedTextRange = nil
          current?.sendEvent("action", ["action": name, "text": words])
        }
      }
      return UIMenu(children: [action("Quote", "quote"), action("Whole message", "whole")] + suggested)
    }
    guard let view = NSClassFromString("RNUITextView"),
          class_addMethod(view, selector, imp_implementationWithBlock(menu), "@@:@{_NSRange=QQ}@") else {
      log.error("The text menu could not be added")
      return false
    }
    return true
  }()

  public func definition() -> ModuleDefinition {
    Name("SwitchboardTextMenu")
    Events("action")
    Constant("installed") { Self.installed }
    OnCreate {
      Self.current = self
      _ = Self.installed
    }
  }
}
